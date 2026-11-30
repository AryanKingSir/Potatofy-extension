import { DEFAULT_SETTINGS } from '../lib/defaults.js';
import { formatBytes, formatMs, normalizeHost } from '../lib/formatters.js';
import { effectiveSiteRule, matchingRuleHosts } from '../lib/site-rules.js';
import { applyPreset, detectPreset, PRESET_NAMES } from '../lib/presets.js';
import { PRESET_INFO } from '../lib/features.js';
import { el, showToast, segmented, setSegmentedValue, siteRuleEditor, siteRuleChangeCount } from '../lib/ui.js';

const $ = (id) => document.getElementById(id);
const els = {
  hostname: $('current-hostname'),
  siteStatus: $('site-status'),
  pageCounts: $('page-counts'),
  pauseBtn: $('pause-btn'),
  boostBtn: $('boost-tab-btn'),
  siteSettings: $('site-settings'),
  siteEditor: $('site-editor'),
  siteChangeCount: $('site-change-count'),
  presetName: $('preset-name'),
  statsScope: $('stats-scope'),
  statsReset: $('stats-reset'),
  discardNow: $('discard-now-btn'),
  statRam: $('stat-ram'),
  statBw: $('stat-bw'),
  statCpu: $('stat-cpu'),
  statReq: $('stat-req'),
  stat3p: $('stat-3p'),
  statTabs: $('stat-tabs'),
};

let settings = { ...DEFAULT_SETTINGS, siteRules: {} };
let currentHostname = null;
let currentTabId = null;
let presetControl = null;
// The site editor is rebuilt only when the stored rule differs from what it
// last showed or saved — rebuilding after every save dropped keyboard focus.
let editorKey = null;

// JSON with sorted keys, so rules compare equal regardless of key order.
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

// ---------- data ----------

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

// Returns { tabId, hostname } without touching module state, so callers can
// commit both together after their own staleness check (#14).
async function getActiveSite() {
  const tab = await getActiveTab();
  const tabId = tab && Number.isFinite(tab.id) ? tab.id : null;
  if (!tab || !tab.url) return { tabId, hostname: null };
  try {
    const url = new URL(tab.url);
    if (!['http:', 'https:'].includes(url.protocol)) return { tabId, hostname: null };
    return { tabId, hostname: normalizeHost(url.hostname) };
  } catch { return { tabId, hostname: null }; }
}

async function loadSettings() {
  // Through the SW rather than storage directly: it converts settings still
  // stored in the 1.x shape right after an update.
  const reply = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (!reply || !reply.settings) throw new Error('could not read settings');
  settings = reply.settings;
}

async function sendSiteRule(host, rule) {
  const reply = await chrome.runtime.sendMessage({ type: 'SET_SITE_RULE', host, rule });
  if (!reply || !reply.ok) throw new Error('save failed');
}

// ---------- preset ----------

function renderPreset() {
  const current = detectPreset(settings);
  els.presetName.textContent = current === 'custom' ? 'Custom settings' : `${PRESET_INFO[current].name} preset`;
  if (!presetControl) {
    presetControl = segmented({
      label: 'Preset',
      options: PRESET_NAMES.map(n => ({ value: n, label: PRESET_INFO[n].name })),
      value: current,
      onChange: async (name) => {
        const prev = settings;
        settings = applyPreset(settings, name);
        render();
        try {
          const reply = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { ...settings, siteRules: undefined } });
          if (!reply || !reply.ok) throw new Error('save failed');
          showToast(`${PRESET_INFO[name].name} preset on. Reload open tabs to apply it fully.`);
        } catch (e) {
          settings = prev;
          render();
          showToast('Couldn\'t switch preset. Try again.');
        }
      },
    });
    $('preset-control').append(presetControl);
  }
  setSegmentedValue(presetControl, current);
}

// ---------- this site ----------

const COUNT_LABELS = [
  ['imagesLazied', 'image', 'images', 'held back'],
  ['videosPreloadNoned', 'video', 'videos', 'not preloaded'],
  ['videosPaused', 'video', 'videos', 'paused'],
  ['autoplayKilled', 'autoplay', 'autoplays', 'stopped'],
  ['prefetchStripped', 'prefetch', 'prefetches', 'skipped'],
  ['siteKillerHits', 'heavy section set', 'heavy section sets', 'hidden'],
];

function describeCounts(c) {
  const blocked = (c.blockedRequests || 0) + (c.blockedFonts || 0) +
    (c.thirdPartyScriptsBlocked || 0) + (c.thirdPartyImagesBlocked || 0) + (c.mediaBlocked || 0);
  const parts = [];
  if (blocked) parts.push(`${blocked} request${blocked === 1 ? '' : 's'} blocked`);
  for (const [key, one, many, verb] of COUNT_LABELS) {
    const n = c[key] || 0;
    if (n) parts.push(`${n} ${n === 1 ? one : many} ${verb}`);
  }
  return parts.length ? `On this page: ${parts.join(', ')}.` : 'Nothing to trim on this page yet.';
}

async function refreshPageCounts() {
  if (!currentHostname || !Number.isFinite(currentTabId)) return;
  const tabId = currentTabId;
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'GET_TAB_STATS', tabId, refresh: true });
    if (tabId !== currentTabId) return; // tab switched while waiting
    if (effectiveSiteRule(currentHostname, settings.siteRules).paused) return;
    els.pageCounts.textContent = describeCounts((reply && reply.counts) || {});
  } catch (e) {}
}

function renderSite() {
  const host = currentHostname;
  els.hostname.textContent = host || 'This page';
  if (!host) {
    els.siteStatus.textContent = '';
    els.pageCounts.textContent = 'Potatofy doesn\'t run on browser or extension pages.';
    els.pauseBtn.disabled = true;
    els.boostBtn.disabled = true;
    els.siteSettings.hidden = true;
    return;
  }
  els.siteSettings.hidden = false;
  els.pauseBtn.disabled = false;
  const eff = effectiveSiteRule(host, settings.siteRules);
  const pausedBy = eff.hosts.filter(h => settings.siteRules[h].paused);
  if (eff.paused) {
    const parent = pausedBy.find(h => h !== host);
    els.siteStatus.textContent = parent ? `Paused for all of ${parent}` : 'Paused';
    els.siteStatus.classList.add('paused');
    els.pageCounts.textContent = 'Potatofy is off on this site.';
    els.pauseBtn.textContent = 'Resume on this site';
  } else {
    els.siteStatus.textContent = 'Active';
    els.siteStatus.classList.remove('paused');
    els.pauseBtn.textContent = 'Pause on this site';
  }
  els.boostBtn.disabled = eff.paused || !Number.isFinite(currentTabId);

  const own = settings.siteRules[host];
  const n = siteRuleChangeCount(own);
  els.siteChangeCount.textContent = n ? String(n) : '';
  const key = `${host}|${eff.paused}|${canonical(own)}|${canonical(settings)}`;
  if (key === editorKey) return;
  editorKey = key;
  if (eff.paused) {
    els.siteEditor.replaceChildren(el('p', { class: 'site-note', text: 'Resume Potatofy here to change single features.' }));
    return;
  }
  let last = own || null;
  els.siteEditor.replaceChildren(siteRuleEditor({
    host, rule: own, globals: settings,
    onSave: async (next) => {
      const jsOrImagesChanged = !!(next && next.jsBlocked) !== !!(last && last.jsBlocked) ||
        !!(next && next.imagesBlocked) !== !!(last && last.imagesBlocked);
      try {
        await sendSiteRule(host, next);
        last = next;
        if (jsOrImagesChanged) showToast('Saved. Reload the page to apply it.');
      } catch (e) {
        showToast(`Couldn't save the setting for ${host}.`);
        editorKey = null; // rebuild from what's really stored
      }
      await loadSettings();
      // Treat the just-saved rule as what the editor already shows.
      if (editorKey !== null) {
        editorKey = `${host}|false|${canonical(settings.siteRules[host])}|${canonical(settings)}`;
      }
      render();
    },
  }));
}

function bindSiteActions() {
  els.pauseBtn.addEventListener('click', async () => {
    const host = currentHostname; // #1 — the site active at click time
    if (!host) return;
    const rules = settings.siteRules || {};
    els.pauseBtn.disabled = true;
    try {
      if (effectiveSiteRule(host, rules).paused) {
        // Resume every rule that pauses this host — including a parent domain
        // (e.g. "example.com" while on "sub.example.com"); otherwise the site
        // could never be resumed from its own page.
        const covering = matchingRuleHosts(host, rules).filter(h => rules[h].paused);
        for (const h of covering) {
          const { paused, ...rest } = rules[h];
          await sendSiteRule(h, rest);
        }
        const parents = covering.filter(h => h !== host);
        if (parents.length) showToast(`Resumed on all of ${parents.join(', ')}`);
      } else {
        await sendSiteRule(host, { ...(rules[host] || {}), paused: true });
      }
    } catch (e) {
      showToast('Couldn\'t save that change. Try again.');
    }
    await loadSettings();
    render();
  });

  els.boostBtn.addEventListener('click', async () => {
    const host = currentHostname;
    const clickedTabId = currentTabId; // the tab this click applies to
    if (!host || !Number.isFinite(clickedTabId)) return;
    const isBoosted = els.boostBtn.dataset.boosted === '1';
    els.boostBtn.disabled = true;
    try {
      if (isBoosted) {
        await chrome.runtime.sendMessage({ type: 'CLEAR_BOOST', tabId: clickedTabId });
        els.boostBtn.textContent = 'Boost removed';
      } else {
        const reply = await chrome.runtime.sendMessage({ type: 'BOOST_TAB', host, tabId: clickedTabId });
        if (reply && reply.ok) {
          els.boostBtn.textContent = 'Boosted';
          els.boostBtn.classList.add('confirmed');
        } else if (reply && reply.reason === 'whitelisted') {
          els.boostBtn.textContent = 'Paused site — no effect';
        } else if (reply && reply.reason === 'host_mismatch') {
          els.boostBtn.textContent = 'Tab changed — try again';
        } else {
          els.boostBtn.textContent = 'Couldn\'t boost';
        }
      }
    } catch (e) {
      els.boostBtn.textContent = 'Couldn\'t boost';
    }
    setTimeout(async () => {
      els.boostBtn.classList.remove('confirmed');
      // The tab-activation handler owns the button once the user has moved on.
      if (currentTabId !== clickedTabId || !currentHostname) return;
      els.boostBtn.disabled = false;
      await refreshBoostState();
    }, 1800);
  });
}

function setBoostBtnDefault() {
  els.boostBtn.replaceChildren('Boost ', el('em', { text: 'this tab' }));
}

// Shows whether the current tab is boosted, so the user can see (and undo) it.
async function refreshBoostState() {
  if (!Number.isFinite(currentTabId) || !currentHostname) {
    els.boostBtn.dataset.boosted = '0';
    els.boostBtn.classList.remove('active');
    setBoostBtnDefault();
    return;
  }
  const tabId = currentTabId;
  let boosted = false;
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'GET_BOOST_STATUS', tabId });
    boosted = !!(reply && reply.boosted);
  } catch (e) {}
  if (tabId !== currentTabId) return;
  els.boostBtn.dataset.boosted = boosted ? '1' : '0';
  els.boostBtn.classList.toggle('active', boosted);
  if (boosted) els.boostBtn.textContent = 'Remove boost';
  else setBoostBtnDefault();
}

// ---------- stats ----------

async function refreshStats() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'GET_STATS' });
    if (!reply || !reply.stats) return;
    const scope = els.statsScope.value || 'session';
    const counters = reply.stats[scope] || {};
    const savings = (reply.savings && reply.savings[scope]) || { ramBytes: 0, bwBytes: 0, cpuMs: 0 };

    // 1.1.1 sanity cap: never display a "RAM saved" value larger than 85% of
    // the device's physical memory.
    const capMB = Number(reply.deviceCapacityMB) || 0;
    const capBytes = capMB > 0 ? Math.floor(capMB * 0.85 * 1024 * 1024) : Infinity;
    const ramDisplayed = Math.min(savings.ramBytes, capBytes);
    const isCapped = ramDisplayed < savings.ramBytes;
    // A real tab-unload measurement makes the headline more than an estimate,
    // so it drops the "~"; a capped value is shown as a lower bound.
    const hasMeasuredData = (counters.realRamFreed || 0) > 0 || (savings.breakdown?.real?.ramBytes ?? 0) > 0;
    const ramPrefix = isCapped ? '≥' : (hasMeasuredData ? '' : '~');

    els.statRam.textContent = ramPrefix + formatBytes(ramDisplayed);
    els.statBw.textContent = '~' + formatBytes(savings.bwBytes);
    els.statCpu.textContent = '~' + formatMs(savings.cpuMs);
    els.statReq.textContent = ((counters.blockedRequests || 0) + (counters.blockedFonts || 0)).toLocaleString();
    els.stat3p.textContent = ((counters.thirdPartyScriptsBlocked || 0) + (counters.thirdPartyImagesBlocked || 0)).toLocaleString();
    els.statTabs.textContent = (counters.tabsDiscarded || 0).toLocaleString();
  } catch (e) {}
}

function bindStats() {
  els.statsScope.addEventListener('change', refreshStats);
  els.statsReset.addEventListener('click', async () => {
    const scope = els.statsScope.value || 'session';
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'RESET_STATS', scope });
      if (!reply || !reply.ok) throw new Error('reset failed');
      refreshStats();
    } catch (e) {
      showToast('Couldn\'t reset the counters. Try again.');
    }
  });
  els.discardNow.addEventListener('click', async () => {
    els.discardNow.disabled = true;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'DISCARD_NOW' });
      const n = (reply && reply.count) || 0;
      showToast(n ? `Unloaded ${n} tab${n === 1 ? '' : 's'}` : 'No tabs to unload right now');
      refreshStats();
    } catch (e) {
      showToast('Couldn\'t unload tabs. Try again.');
    }
    els.discardNow.disabled = false;
  });
}

// ---------- wiring ----------

function render() {
  renderPreset();
  renderSite();
}

// Refresh the site panel when the user switches tabs while the popup is open
// (e.g. a pinned popup window). Each refresh is numbered so an older lookup
// that resolves late can't overwrite a newer one (#14).
function bindTabActivation() {
  let refreshSeq = 0;
  const refreshSite = async () => {
    const seq = ++refreshSeq;
    const site = await getActiveSite();
    if (seq !== refreshSeq) return;
    currentTabId = site.tabId;
    currentHostname = site.hostname;
    els.pageCounts.textContent = '';
    renderSite();
    await Promise.all([refreshBoostState(), refreshPageCounts()]);
  };
  chrome.tabs.onActivated.addListener(() => { refreshSite().catch(() => {}); });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (tabId === currentTabId && changeInfo.url) refreshSite().catch(() => {});
  });
}

let initPromise = null;
let statsPollTimer = null;
async function initPopup() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    ({ tabId: currentTabId, hostname: currentHostname } = await getActiveSite());
    await loadSettings();
    render();
    bindSiteActions();
    bindStats();
    bindTabActivation();
    $('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.stats || changes.calibratedBandwidth) refreshStats();
      if (changes.settings) loadSettings().then(render).catch(() => {});
    });
    refreshStats();
    // Keeps the "live" stats card current between the SW's minute flushes.
    if (!statsPollTimer) statsPollTimer = setInterval(() => { refreshStats(); refreshPageCounts(); }, 3000);
    await Promise.all([refreshBoostState(), refreshPageCounts()]);
  })();
  try {
    await initPromise;
  } catch (e) {
    initPromise = null;
    throw e;
  }
}

// ---------- privacy notice (first run) ----------

const privacyModal = $('privacy-modal');
const privacyCheckbox = $('privacy-accept-check');
const privacyAcceptBtn = $('privacy-accept-btn');

function showPrivacyModal() {
  privacyModal.style.display = 'flex';
  const popupEl = document.querySelector('.popup');
  popupEl.style.opacity = '0.4';
  popupEl.inert = true; // keyboard users can't reach the controls underneath
  privacyCheckbox.focus();
}

function hidePrivacyModal() {
  privacyModal.style.display = 'none';
  const popupEl = document.querySelector('.popup');
  popupEl.style.opacity = '1';
  popupEl.inert = false;
}

privacyCheckbox.addEventListener('change', () => {
  privacyAcceptBtn.disabled = !privacyCheckbox.checked;
});

privacyAcceptBtn.addEventListener('click', async () => {
  try {
    await chrome.storage.local.set({ privacyAccepted: true });
    hidePrivacyModal();
    await initPopup();
  } catch (e) {
    console.error('[Potatofy] popup init failed after privacy acceptance:', e);
    showToast('Something went wrong. Close and reopen the popup.');
  }
});

document.addEventListener('DOMContentLoaded', async () => {
  let accepted = false;
  try { accepted = (await chrome.storage.local.get('privacyAccepted')).privacyAccepted === true; } catch (e) {}
  if (!accepted) { showPrivacyModal(); return; }
  try {
    await initPopup();
  } catch (e) {
    console.error('[Potatofy] popup init failed:', e);
    showToast('Something went wrong. Close and reopen the popup.');
  }
});
