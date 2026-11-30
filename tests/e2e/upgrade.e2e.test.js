// Real upgrade path in Chromium: run the 1.2.1 code (from git history) with a
// whitelist and a "Kill JS" site, then start the browser on the current code
// with the same profile — Chrome then updates the extension in place
// (onInstalled 'update').
//
// How the update is simulated: the two versions live in separate folders that
// share one extension id (a test-only manifest "key"), and the profile's
// cached service-worker scripts are deleted between the runs. Reloading a
// command-line-loaded extension in place doesn't work under Playwright, and
// without dropping the cache Chromium keeps running the old worker script.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, cp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ROOT } from '../helpers/chrome-mock.js';
import { startFixtureServer } from './helpers.js';

// Last 1.x commit (sweep-9 fixes, version 1.2.1). CI needs full history.
const V1_COMMIT = '12a2d2e';
const EXT_FILES = ['manifest.json', 'content-script.js', 'main-throttle.js', 'service-worker.js',
  'sw', 'icons', 'popup', 'options', 'onboarding', 'lib', 'rules', 'surrogates'];

let srv, ctx, profile, v1Dir, v2Dir, extId, skipReason = null;

const haveCommit = () => {
  try { execFileSync('git', ['cat-file', '-e', `${V1_COMMIT}^{commit}`], { cwd: ROOT, stdio: 'ignore' }); return true; }
  catch { return false; }
};

async function setKey(dir, key) {
  const file = path.join(dir, 'manifest.json');
  const m = JSON.parse(await readFile(file, 'utf8'));
  m.key = key;
  await writeFile(file, JSON.stringify(m, null, 2));
}

function launch(dir) {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: !process.env.HEADED,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`, '--host-resolver-rules=MAP * 127.0.0.1'],
  });
}

async function worker(c) {
  const [w] = c.serviceWorkers();
  return w || c.waitForEvent('serviceworker');
}

const waitFor = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch {} await new Promise(r => setTimeout(r, 150)); }
  return false;
};

before(async () => {
  if (!haveCommit()) { skipReason = `git history without ${V1_COMMIT} (shallow clone)`; return; }
  srv = await startFixtureServer();
  profile = await mkdtemp(path.join(os.tmpdir(), 'potatofy-upgrade-profile-'));
  v1Dir = await mkdtemp(path.join(os.tmpdir(), 'potatofy-v1-'));
  v2Dir = await mkdtemp(path.join(os.tmpdir(), 'potatofy-v2-'));
  const tar = execFileSync('git', ['archive', '--format=tar', V1_COMMIT], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', v1Dir], { input: tar });
  for (const f of EXT_FILES) await cp(path.join(ROOT, f), path.join(v2Dir, f), { recursive: true });
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await setKey(v1Dir, key);
  await setKey(v2Dir, key);

  // Run 1 (1.2.1): fresh install, then store a 1.x user's data.
  ctx = await launch(v1Dir);
  let w = await worker(ctx);
  extId = new URL(w.url()).host;
  assert.equal(await w.evaluate(() => chrome.runtime.getManifest().version), '1.2.1');
  assert.ok(await waitFor(() => w.evaluate(async () => !!(await chrome.storage.local.get('settings')).settings)));
  await w.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({
      privacyAccepted: true,
      settings: { ...settings, whitelist: ['shop.test', 'mail.test'], potatoSites: { 'heavy.test': { js: true, img: false } } },
    });
  });
  await ctx.close();

  // Run 2 (1.2.1, browser restart): 1.x's own startup installs its per-host rules.
  ctx = await launch(v1Dir);
  w = await worker(ctx);
  assert.ok(await waitFor(async () => (await w.evaluate(() => chrome.declarativeNetRequest.getDynamicRules()))
    .some(r => r.condition.initiatorDomains?.[0] === 'shop.test')), '1.x per-host whitelist rules installed');
  await ctx.close();

  // Run 3: the same profile on the current code — Chrome updates the extension.
  await rm(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
  ctx = await launch(v2Dir);
});

after(async () => {
  await ctx?.close();
  await srv?.close();
  for (const d of [profile, v1Dir, v2Dir]) if (d) await rm(d, { recursive: true, force: true });
});

test('the extension updated in place to 2.0 (same id)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const w = await worker(ctx);
  assert.equal(new URL(w.url()).host, extId);
  assert.equal(await w.evaluate(() => chrome.runtime.getManifest().version), '2.0.0');
});

test('1.x whitelist and Kill JS sites became site rules; other settings kept', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const w = await worker(ctx);
  let s;
  assert.ok(await waitFor(async () => {
    s = (await w.evaluate(() => chrome.storage.local.get('settings'))).settings;
    return s.schemaVersion === 2;
  }), 'settings rewritten by the update');
  assert.equal(s.whitelist, undefined);
  assert.equal(s.potatoSites, undefined);
  assert.deepEqual(s.siteRules, { 'shop.test': { paused: true }, 'mail.test': { paused: true }, 'heavy.test': { jsBlocked: true } });
  assert.equal(s.blockingEnabled, true);
});

test('1.x per-host DNR rules are replaced by the 2.0 list rules', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const w = await worker(ctx);
  let rules;
  assert.ok(await waitFor(async () => {
    rules = await w.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
    return rules.some(r => r.id === 10001);
  }));
  assert.deepEqual(rules.map(r => r.id).sort((a, b) => a - b), [10000, 10001, 10002]);
  assert.deepEqual([...rules.find(r => r.id === 10000).condition.topDomains].sort(), ['mail.test', 'shop.test']);
});

test('What\'s New opens once', async (t) => {
  if (skipReason) return t.skip(skipReason);
  assert.ok(await waitFor(() => ctx.pages().some(p => p.url().includes('/onboarding/onboarding.html?mode=update'))));
  assert.equal(ctx.pages().filter(p => p.url().includes('/onboarding/')).length, 1);
});

test('blocking behaves after the update: allowed on the paused site, blocked elsewhere', async (t) => {
  if (skipReason) return t.skip(skipReason);
  let m = srv.mark();
  let page = await ctx.newPage();
  await page.goto(srv.url('shop.test', '/tracker.html'));
  await page.waitForTimeout(400);
  await page.close();
  assert.ok(srv.sawSince(m, 'doubleclick.net', '/ad.js'), 'paused (ex-whitelisted) site loads trackers');
  m = srv.mark();
  page = await ctx.newPage();
  await page.goto(srv.url('news.test', '/tracker.html'));
  await page.waitForTimeout(400);
  await page.close();
  assert.equal(srv.sawSince(m, 'doubleclick.net', '/ad.js'), false, 'blocked on a normal site');
});
