#!/usr/bin/env node
// Potatofy memory / data benchmark.
//
// Loads the same set of real sites in Chromium with and without the extension
// and measures the browser's total memory and the data it downloaded. Runs
// alternate (with, without, without, with, …) and the report uses medians,
// because live sites change between loads.
//
//   node scripts/benchmark.mjs                     # 3 runs per mode, 6 min idle
//   node scripts/benchmark.mjs --runs 1 --idle 0   # quick check that it works
//
// Options:
//   --runs N        runs per mode (default 3)
//   --idle MIN      minutes to leave the tabs idle before measuring (default 6:
//                   past Balanced's 5-minute tab-unload threshold)
//   --preset NAME   light | balanced | max (default balanced)
//   --sites FILE    one URL per line (default: the built-in list below)
//   --settle SEC    seconds to wait after each page loads (default 8)
//   --headed        show the browser. Background tabs are only "hidden" in a
//                   real window, so background-JS freezing and video pausing
//                   only take effect with --headed. Don't use the machine
//                   while it runs.
//   --out DIR       where to write results (default benchmark-results/)
//
// Memory is the sum over every Chromium process of macOS's physical footprint
// (what Activity Monitor shows) or Linux's PSS (shared pages split fairly);
// elsewhere RSS. Close other heavy apps first and keep the machine idle.

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_SITES = [
  'https://en.wikipedia.org/wiki/Raspberry_Pi',
  'https://www.bbc.com/news',
  'https://www.theguardian.com/international',
  'https://edition.cnn.com/',
  'https://www.reddit.com/r/raspberry_pi/',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://stackoverflow.com/questions/11227809',
  'https://www.amazon.com/',
  'https://www.espn.com/',
  'https://www.imdb.com/',
];

// ---------- options ----------

function parseArgs(argv) {
  const opts = { runs: 3, idle: 6, preset: 'balanced', sites: null, settle: 8, headed: false, out: path.join(ROOT, 'benchmark-results') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--runs') opts.runs = Number(next());
    else if (a === '--idle') opts.idle = Number(next());
    else if (a === '--preset') opts.preset = next();
    else if (a === '--sites') opts.sites = next();
    else if (a === '--settle') opts.settle = Number(next());
    else if (a === '--headed') opts.headed = true;
    else if (a === '--out') opts.out = path.resolve(next());
    else if (a === '--help' || a === '-h') { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 30).join('\n')); process.exit(0); }
    else throw new Error(`unknown option: ${a}`);
  }
  if (!(opts.runs >= 1)) throw new Error('--runs must be at least 1');
  if (!(opts.idle >= 0)) throw new Error('--idle must be 0 or more');
  if (!['light', 'balanced', 'max'].includes(opts.preset)) throw new Error('--preset must be light, balanced or max');
  return opts;
}

// ---------- process memory ----------

function processTree(userDataDir) {
  const lines = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\n');
  const procs = [];
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] });
  }
  const root = procs.find(p => p.cmd.includes(`--user-data-dir=${userDataDir}`) && !p.cmd.includes('--type='));
  if (!root) throw new Error('could not find the Chromium browser process');
  const tree = [root];
  for (let i = 0; i < tree.length; i++) {
    for (const p of procs) if (p.ppid === tree[i].pid) tree.push(p);
  }
  return tree.map(p => {
    const t = (p.cmd.match(/--type=([\w-]+)/) || [])[1];
    const utility = (p.cmd.match(/--utility-sub-type=([\w.]+)/) || [])[1];
    const kind = !t ? 'browser'
      : t === 'gpu-process' ? 'gpu'
      : t === 'renderer' ? (p.cmd.includes('--extension-process') ? 'extension' : 'renderer')
      : t === 'utility' ? (utility && utility.includes('network') ? 'network' : 'utility')
      : t;
    return { pid: p.pid, kind };
  });
}

function memoryBytes(pids) {
  const out = new Map();
  if (process.platform === 'darwin') {
    // One call per process: footprint fails the whole call if any listed
    // process has exited, and short-lived helpers come and go. The header line
    // is "<name> [<pid>]: 64-bit    Footprint: <n> B".
    for (const pid of pids) {
      let text = '';
      try { text = execFileSync('footprint', ['-f', 'bytes', '--pid', String(pid)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch (e) { text = e.stdout || ''; }
      const m = text.match(/\[(\d+)\]:[^\n]*?Footprint:\s*([\d,]+)\s*B/);
      if (m) out.set(Number(m[1]), Number(m[2].replace(/,/g, '')));
    }
  } else if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        const t = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        const m = t.match(/^Pss:\s+(\d+)\s+kB/m);
        if (m) out.set(pid, Number(m[1]) * 1024);
      } catch {}
    }
  }
  // Fallback (and for pids footprint/smaps missed): RSS.
  const missing = pids.filter(p => !out.has(p));
  if (missing.length) {
    // Short-lived helpers can exit between listing and measuring; ps then
    // exits non-zero but still prints the rest.
    let t = '';
    try { t = execFileSync('ps', ['-o', 'pid=,rss=', '-p', missing.join(',')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch (e) { t = e.stdout || ''; }
    for (const line of t.trim().split('\n')) {
      const [pid, rss] = line.trim().split(/\s+/).map(Number);
      if (pid) out.set(pid, rss * 1024);
    }
  }
  return out;
}

function measure(userDataDir) {
  const tree = processTree(userDataDir);
  const mem = memoryBytes(tree.map(p => p.pid));
  const byKind = {};
  let total = 0;
  for (const p of tree) {
    const b = mem.get(p.pid) || 0;
    byKind[p.kind] = (byKind[p.kind] || 0) + b;
    total += b;
  }
  return { total, byKind, processes: tree.length };
}

// ---------- one run ----------

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function setUpExtension(ctx, preset) {
  let [worker] = ctx.serviceWorkers();
  if (!worker) worker = await ctx.waitForEvent('serviceworker');
  await worker.evaluate(async () => {
    for (let i = 0; i < 100 && !(await chrome.storage.local.get('settings')).settings; i++) await new Promise(r => setTimeout(r, 100));
  });
  const id = new URL(worker.url()).host;
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/options/options.html`);
  await page.evaluate(async (name) => {
    const { applyPreset } = await import('../lib/presets.js');
    const { settings } = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    const r = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { ...applyPreset(settings, name), siteRules: undefined } });
    if (!r || !r.ok) throw new Error('could not apply the preset');
    await chrome.storage.local.set({ privacyAccepted: true });
  }, preset);
  await page.close();
  for (const p of ctx.pages()) if (p.url().startsWith('chrome-extension://')) await p.close();
  return worker;
}

async function runOnce({ withExt, opts, sites, log }) {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'potatofy-bench-'));
  const args = ['--no-first-run', '--no-default-browser-check'];
  if (withExt) args.push(`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`);
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium', headless: !opts.headed, args, viewport: { width: 1280, height: 800 },
  });
  try {
    const worker = withExt ? await setUpExtension(ctx, opts.preset) : null;
    let bytes = 0;
    ctx.on('requestfinished', async (req) => {
      try { const s = await req.sizes(); bytes += s.responseBodySize + s.responseHeadersSize; } catch {}
    });
    const pages = [];
    for (const url of sites) {
      const page = await ctx.newPage();
      pages.push(page);
      try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }); }
      catch (e) { log(`    ${url}: ${e.message.split('\n')[0]}`); }
      await sleep(opts.settle * 1000);
    }
    for (const p of ctx.pages()) if (p.url() === 'about:blank' && !pages.includes(p)) await p.close().catch(() => {});
    // The last site stays in front; everything else sits in the background.
    const loaded = measure(userDataDir);
    if (opts.idle > 0) {
      log(`    idle ${opts.idle} min…`);
      await sleep(opts.idle * 60 * 1000);
    }
    const final = measure(userDataDir);
    let unloadedTabs = null;
    if (worker) {
      unloadedTabs = await worker.evaluate(async () => (await chrome.tabs.query({ discarded: true })).length).catch(() => null);
    }
    return { mode: withExt ? 'with' : 'without', loaded, final, bytes, unloadedTabs };
  } finally {
    await ctx.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
}

// ---------- report ----------

const MB = (b) => b / (1024 * 1024);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmtMB = (b) => `${Math.round(MB(b)).toLocaleString('en-US')} MB`;

function summarize(results, opts, sites) {
  const pick = (mode) => results.filter(r => r.mode === mode);
  const without = pick('without');
  const withExt = pick('with');
  const kinds = [...new Set(results.flatMap(r => Object.keys(r.final.byKind)))].sort();
  const med = (rs, f) => median(rs.map(f));
  const row = (label, f, fmt = fmtMB) => {
    const a = med(without, f);
    const b = med(withExt, f);
    const d = b - a;
    const sign = d <= 0 ? '−' : '+';
    const pct = a ? ` (${sign}${Math.abs(Math.round((d / a) * 100))}%)` : ''; // no baseline, no percentage
    return `| ${label} | ${fmt(a)} | ${fmt(b)} | ${sign}${fmt(Math.abs(d))}${pct} |`;
  };
  const lines = [
    `# Potatofy benchmark — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    '',
    `- Machine: ${os.cpus()[0]?.model || os.arch()}, ${Math.round(os.totalmem() / 1024 ** 3)} GB RAM, ${os.type()} ${os.release()}`,
    `- Chromium ${opts.chromiumVersion}, ${opts.headed ? 'headed' : 'headless'}; Potatofy preset: ${opts.preset}`,
    `- ${opts.runs} run(s) per mode, alternating; ${sites.length} sites, ${opts.settle}s settle each, then ${opts.idle} min idle`,
    `- Memory: ${process.platform === 'darwin' ? 'physical footprint (Activity Monitor)' : process.platform === 'linux' ? 'PSS' : 'RSS'}, summed over all Chromium processes; medians`,
    '',
    '| | Without Potatofy | With Potatofy | Difference |',
    '|---|---:|---:|---:|',
    row('**Total memory, after idle**', r => r.final.total),
    row('Total memory, right after loading', r => r.loaded.total),
    ...kinds.map(k => row(`  ${k} processes (after idle)`, r => r.final.byKind[k] || 0)),
    row('Data downloaded', r => r.bytes),
    '',
    `Tabs unloaded by Potatofy (median): ${median(withExt.map(r => r.unloadedTabs ?? 0))} of ${sites.length}`,
    '',
    'Sites:',
    ...sites.map(s => `- ${s}`),
  ];
  return lines.join('\n') + '\n';
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sites = opts.sites
    ? (await readFile(opts.sites, 'utf8')).split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'))
    : DEFAULT_SITES;
  if (!existsSync(path.join(ROOT, 'manifest.json'))) throw new Error('run from the Potatofy repository');
  const log = (...a) => console.log(...a);
  const browser = await chromium.launch({ channel: 'chromium' });
  opts.chromiumVersion = browser.version();
  await browser.close();

  const minutes = Math.round(opts.runs * 2 * (sites.length * (opts.settle + 3) / 60 + opts.idle));
  log(`Potatofy benchmark: ${opts.runs} run(s) per mode, about ${minutes} min. Keep the machine idle.`);
  const results = [];
  for (let i = 0; i < opts.runs; i++) {
    // Alternate which mode goes first so slow drift (thermal, network) cancels out.
    const order = i % 2 === 0 ? [true, false] : [false, true];
    for (const withExt of order) {
      log(`run ${i + 1}/${opts.runs} ${withExt ? 'with' : 'without'} Potatofy`);
      const r = await runOnce({ withExt, opts, sites, log });
      log(`    ${fmtMB(r.final.total)} total, ${fmtMB(r.bytes)} downloaded${r.unloadedTabs != null ? `, ${r.unloadedTabs} tabs unloaded` : ''}`);
      results.push(r);
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(opts.out, stamp);
  await mkdir(dir, { recursive: true });
  const summary = summarize(results, opts, sites);
  await writeFile(path.join(dir, 'results.json'), JSON.stringify({ opts, sites, results }, null, 2));
  await writeFile(path.join(dir, 'summary.md'), summary);
  log('\n' + summary);
  log(`Saved to ${dir}`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
