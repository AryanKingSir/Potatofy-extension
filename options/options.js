import { DEFAULT_SETTINGS, ALLOWED_THRESHOLDS, ALLOWED_PRESSURE_MB } from '../lib/defaults.js';
import { normalizeHost, formatBytes } from '../lib/formatters.js';
import { FEATURES, FEATURE_GROUPS, PRESET_INFO } from '../lib/features.js';
import { applyPreset, detectPreset, PRESET_NAMES } from '../lib/presets.js';
import { el, showToast, segmented, setSegmentedValue, switchRow, siteRuleEditor, siteRuleChangeCount } from '../lib/ui.js';

const IS_PACKAGED = !!chrome.runtime.getManifest().update_url;
const $ = (id) => document.getElementById(id);

let settings = null;          // last settings read from / saved to the SW
let openEditorHost = null;    // site whose editor is expanded
let presetControl = null;

// ---------- data ----------

async function loadSettings() {
  const reply = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (!reply || !reply.settings) throw new Error('could not read settings');
  settings = reply.settings;
}

// Saves global settings (not site rules — those go through SET_SITE_RULE).
// Re-renders from the stored result; on failure re-reads and says so.
async function saveSettings(next) {
  const prev = settings;
  settings = next;
  render();
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { ...next, siteRules: undefined } });
    if (!reply || !reply.ok) throw new Error('save failed');
    if (reply.rulesOk === false) showToast('Saved, but some blocking rules could not be applied');
  } catch (e) {
    settings = prev;
    render();
    showToast('Couldn\'t save that change. Try again.');
  }
}

async function saveSiteRule(host, rule) {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'SET_SITE_RULE', host, rule });
    if (!reply || !reply.ok) throw new Error('save failed');
  } catch (e) {
    showToast(`Couldn't save the setting for ${host}.`);
  }
  await loadSettings();
  render();
}

// ---------- preset ----------

function renderPreset() {
  const current = detectPreset(settings);
  if (!presetControl) {
    presetControl = segmented({
      label: 'Preset',
      options: PRESET_NAMES.map(n => ({ value: n, label: PRESET_INFO[n].name })),
      value: current,
      onChange: (name) => saveSettings(applyPreset(settings, name)),
    });
    $('preset-control').append(presetControl);
  }
  setSegmentedValue(presetControl, current);
  $('preset-desc').textContent = current === 'custom'
    ? 'Custom: your own mix. Pick a preset to replace it.'
    : PRESET_INFO[current].desc;
}

// ---------- features ----------

function select(id, values, current, format, onChange) {
  const s = el('select', { id, class: 'threshold-select' });
  for (const v of values) s.append(el('option', { value: String(v), text: format(v) }));
  s.value = String(current);
  s.addEventListener('change', () => onChange(Number(s.value)));
  return s;
}

function featureExtra(f) {
  if (f.key === 'tabSuspendEnabled') {
    const discard = el('button', { type: 'button', class: 'btn-pill btn-mini', id: 'discard-now-btn', text: 'Unload idle tabs now' });
    discard.addEventListener('click', async () => {
      discard.disabled = true;
      try {
        const r = await chrome.runtime.sendMessage({ type: 'DISCARD_NOW' });
        const n = (r && r.count) || 0;
        showToast(n ? `Unloaded ${n} tab${n === 1 ? '' : 's'}` : 'No tabs to unload right now');
      } catch (e) {
        showToast('Couldn\'t unload tabs. Try again.');
      } finally {
        discard.disabled = false;
      }
    });
    return el('div', { class: 'sub-controls' },
      el('label', { class: 'inline-row' }, el('span', { text: 'After' }),
        select('idle-threshold', ALLOWED_THRESHOLDS, settings.idleThresholdMinutes, m => `${m} min idle`,
          v => saveSettings({ ...settings, idleThresholdMinutes: v }))),
      discard);
  }
  if (f.key === 'memoryPressureEnabled') {
    return el('div', { class: 'sub-controls' },
      el('label', { class: 'inline-row' }, el('span', { text: 'When free memory is below' }),
        select('pressure-threshold', ALLOWED_PRESSURE_MB, settings.memoryPressureThresholdMB,
          mb => (mb >= 1000 ? `${mb / 1000} GB` : `${mb} MB`),
          v => saveSettings({ ...settings, memoryPressureThresholdMB: v }))));
  }
  return null;
}

function renderFeatures() {
  const root = $('feature-groups');
  root.replaceChildren();
  for (const g of FEATURE_GROUPS) {
    const list = el('div', { class: 'popup-toggles' });
    for (const f of FEATURES.filter(x => x.group === g.id)) {
      const row = switchRow({
        id: `feature-${f.key}`, name: f.name, desc: f.desc, checked: settings[f.key],
        onChange: (on) => saveSettings({ ...settings, [f.key]: on }),
      });
      const extra = featureExtra(f);
      if (extra) row.classList.add('popup-toggle--expand'); // sub-controls draw the rule
      list.append(row);
      if (extra) list.append(extra);
    }
    root.append(el('div', { class: 'feature-group' },
      el('h3', { text: g.name }), el('p', { class: 'section-desc', text: g.blurb }), list));
  }
}

// ---------- sites ----------

function ruleSummary(rule) {
  if (rule.paused) return 'Paused';
  const n = siteRuleChangeCount(rule);
  return `${n} setting${n === 1 ? '' : 's'} changed`;
}

function renderSites() {
  const list = $('site-list');
  const filter = normalizeHost($('site-filter').value);
  const rules = settings.siteRules || {};
  const hosts = Object.keys(rules).sort();
  if (openEditorHost && !hosts.includes(openEditorHost)) hosts.unshift(openEditorHost); // just added
  list.replaceChildren();
  for (const host of hosts) {
    if (filter && !host.includes(filter)) continue;
    const rule = rules[host] || {};
    const open = host === openEditorHost;
    const toggle = el('button', {
      type: 'button', class: 'btn-pill btn-mini', text: open ? 'Done' : 'Edit',
      'aria-expanded': open ? 'true' : 'false',
      onclick: () => { openEditorHost = open ? null : host; renderSites(); },
    });
    const remove = el('button', {
      type: 'button', class: 'btn-pill btn-mini btn-ghost', text: 'Remove', 'aria-label': `Remove settings for ${host}`,
      onclick: () => { if (openEditorHost === host) openEditorHost = null; saveSiteRule(host, null); },
    });
    const li = el('li', { class: 'site-item' + (open ? ' open' : '') },
      el('div', { class: 'site-item-head' },
        el('span', { class: 'site-item-host', text: host }),
        el('span', { class: 'site-item-summary', text: rules[host] ? ruleSummary(rule) : 'No changes yet' }),
        toggle, rules[host] ? remove : null));
    if (open) {
      li.append(switchRow({
        id: 'site-paused', name: 'Pause Potatofy on this site',
        desc: 'Every feature is off here, including blocking.', checked: !!rule.paused,
        onChange: (on) => {
          const next = { ...rule };
          if (on) next.paused = true; else delete next.paused;
          saveSiteRule(host, next);
        },
      }));
      if (!rule.paused) {
        li.append(siteRuleEditor({ host, rule, globals: settings, onSave: (next) => saveSiteRule(host, next) }));
      }
    }
    list.append(li);
  }
  $('site-empty').hidden = hosts.length > 0;
}

function bindSites() {
  $('site-filter').addEventListener('input', renderSites);
  $('site-add').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('site-add-input');
    let host = input.value.trim();
    try { if (/^[a-z]+:\/\//i.test(host)) host = new URL(host).hostname; } catch (err) {}
    host = normalizeHost(host.split('/')[0]);
    if (!/^[a-z0-9.-]+\.[a-z0-9-]{2,}$|^localhost$/.test(host)) {
      showToast('Enter a site address like example.com');
      return;
    }
    input.value = '';
    openEditorHost = host;
    renderSites();
  });
}

// ---------- history ----------

function shortDay(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function dayBlocked(c) {
  return (c.blockedRequests || 0) + (c.blockedFonts || 0) + (c.thirdPartyScriptsBlocked || 0) +
    (c.thirdPartyImagesBlocked || 0) + (c.mediaBlocked || 0);
}

function renderHistory(daily) {
  const fig = $('history');
  const max = Math.max(0, ...daily.map(d => d.savings.ramBytes));
  if (!max) {
    fig.replaceChildren(el('p', { class: 'section-desc empty', text: 'Nothing recorded yet. Check back after a day of browsing.' }));
    return;
  }
  const tip = el('div', { class: 'history-tip', role: 'presentation', hidden: true });
  const bars = el('div', { class: 'history-bars' });
  daily.forEach((d, i) => {
    const pct = (d.savings.ramBytes / max) * 100;
    const label = `${i === daily.length - 1 ? 'Today' : shortDay(d.day)}: ~${formatBytes(d.savings.ramBytes)} saved, ${dayBlocked(d.counters).toLocaleString()} requests blocked, ${(d.counters.tabsDiscarded || 0).toLocaleString()} tabs unloaded`;
    const col = el('div', { class: 'history-col' },
      el('div', { class: 'history-bar' + (d.savings.ramBytes ? '' : ' empty'), style: `height:${Math.max(pct, d.savings.ramBytes ? 2 : 0)}%` }));
    col.addEventListener('mouseenter', () => {
      tip.textContent = label;
      tip.hidden = false;
      // Centre over the bar, but keep the whole tooltip inside the plot.
      const half = tip.offsetWidth / 2;
      const center = col.offsetLeft + col.offsetWidth / 2;
      tip.style.left = `${Math.min(Math.max(center, half), bars.offsetWidth - half)}px`;
    });
    col.addEventListener('mouseleave', () => { tip.hidden = true; });
    bars.append(col);
  });
  const table = el('table', { class: 'history-table' },
    el('thead', {}, el('tr', {}, ...['Day', 'Memory saved', 'Requests blocked', 'Tabs unloaded'].map(h => el('th', { scope: 'col', text: h })))),
    el('tbody', {}, ...daily.slice().reverse().filter(d => d.savings.ramBytes || dayBlocked(d.counters)).map(d =>
      el('tr', {},
        el('th', { scope: 'row', text: shortDay(d.day) }),
        el('td', { class: 'num', text: '~' + formatBytes(d.savings.ramBytes) }),
        el('td', { class: 'num', text: dayBlocked(d.counters).toLocaleString() }),
        el('td', { class: 'num', text: (d.counters.tabsDiscarded || 0).toLocaleString() })))));
  fig.replaceChildren(
    el('div', { class: 'history-plot' },
      el('div', { class: 'history-axis' },
        el('span', { class: 'num', text: '~' + formatBytes(max) }), el('span', { class: 'num', text: '0' })),
      el('div', { class: 'history-area' }, bars, tip)),
    el('div', { class: 'history-days' },
      el('span', { text: shortDay(daily[0].day) }), el('span', { text: 'Today' })),
    el('details', { class: 'history-details' }, el('summary', { text: 'Show as table' }), table));
}

let historyTimer = null;
async function refreshHistory() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'GET_STATS' });
    if (reply && Array.isArray(reply.daily)) renderHistory(reply.daily);
  } catch (e) {}
}

// ---------- sync ----------

function renderSync() {
  const root = $('sync-controls');
  root.replaceChildren(
    switchRow({
      id: 'toggle-cloud-sync', name: 'Sync settings with your Google account',
      desc: 'Copies your feature choices to other computers signed in to Chrome. Site settings stay on this computer.',
      checked: settings.useCloudSync,
      onChange: (on) => saveSettings({ ...settings, useCloudSync: on, syncHostsToCloud: on ? settings.syncHostsToCloud : false }),
    }),
    switchRow({
      id: 'toggle-sync-hosts', name: 'Also sync site settings',
      desc: 'Your list of sites will be stored in your Google account.',
      checked: settings.syncHostsToCloud,
      onChange: (on) => saveSettings({ ...settings, syncHostsToCloud: on }),
    }));
  $('toggle-sync-hosts').disabled = !settings.useCloudSync;
}

// ---------- backup ----------

function bindBackup() {
  $('export-btn').addEventListener('click', () => {
    const data = { potatofy: chrome.runtime.getManifest().version, exportedAt: new Date().toISOString(), settings };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const a = el('a', { href: url, download: 'potatofy-settings.json' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  $('import-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const incoming = parsed && typeof parsed === 'object' && parsed.settings ? parsed.settings : parsed;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('not settings');
      // Sent WITH siteRules (or 1.x whitelist/potatoSites): the service worker
      // validates every field, so a hand-edited file can't store bad data.
      const reply = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { ...DEFAULT_SETTINGS, ...incoming } });
      if (!reply || !reply.ok) throw new Error('save failed');
      await loadSettings();
      render();
      showToast('Settings loaded from file');
    } catch (err) {
      showToast('That file isn\'t a Potatofy settings file.');
    }
  });
}

// ---------- diagnostics (dev builds) ----------

function renderTestResults({ passed, failed, total, results }) {
  const box = $('test-results');
  box.replaceChildren(el('div', {
    class: 'test-summary ' + (failed === 0 ? 'all-pass' : 'has-fail'),
    text: failed === 0 ? `All ${total} checks passed` : `${passed} of ${total} passed, ${failed} failed`,
  }));
  let lastSuite = null;
  for (const r of results) {
    if (r.suite !== lastSuite) { box.append(el('div', { class: 'test-suite-label', text: r.suite })); lastSuite = r.suite; }
    box.append(el('div', { class: 'test-line ' + (r.ok ? 'test-pass' : 'test-fail') },
      el('span', { class: 'test-icon', text: r.ok ? '✓' : '✗' }), el('span', { class: 'test-name', text: r.name })));
    if (!r.ok && r.error) box.append(el('span', { class: 'test-error', text: r.error }));
  }
  box.classList.remove('hidden');
}

function bindDiagnostics() {
  if (IS_PACKAGED) { $('diag-section').remove(); return; }
  const btn = $('run-tests-btn');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Running…';
    try {
      const tests = window.__potatofyTests;
      if (!tests || typeof tests.run !== 'function') throw new Error('test runner not loaded');
      renderTestResults(await tests.run());
    } catch (e) {
      $('test-results').replaceChildren(el('div', { class: 'test-summary has-fail', text: 'Runner error: ' + (e && e.message ? e.message : String(e)) }));
      $('test-results').classList.remove('hidden');
    }
    await loadSettings();
    render();
    btn.textContent = 'Run diagnostics';
    btn.disabled = false;
  });
}

// ---------- wiring ----------

function render() {
  // Sections are rebuilt from the saved settings; put keyboard focus back on
  // the control the user was on.
  const focusedId = document.activeElement && document.activeElement.id;
  renderPreset();
  renderFeatures();
  renderSites();
  renderSync();
  if (focusedId && $(focusedId)) $(focusedId).focus();
}

async function init() {
  $('version').textContent = chrome.runtime.getManifest().version;
  await loadSettings();
  render();
  bindSites();
  bindBackup();
  bindDiagnostics();
  refreshHistory();
  // Stay in sync with changes made in the popup or another options tab.
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    if (changes.statsDaily && !historyTimer) {
      historyTimer = setTimeout(() => { historyTimer = null; refreshHistory(); }, 1000);
    }
    if (!changes.settings) return;
    await loadSettings();
    render();
  });
}

init().catch(() => showToast('Couldn\'t load settings. Reload the page.'));
