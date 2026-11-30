// runtime.onMessage router.

import { STATS_WEIGHTS, EMPTY_COUNTERS, computeSavings } from '../lib/stats-weights.js';
import { boostedTabs, boostTab, clearBoostForTab } from './boost.js';
import { MAX_INCREMENT, MAX_COUNTER_VALUE, PRIVILEGED_MESSAGE_TYPES } from './constants.js';
import { buildContentDetail } from './content-detail.js';
import { discardEligibleTabs, getDeviceCapacityMB } from './discard.js';
import { syncDynamicRulesLocked, reconcileStaticRulesets, syncContentSettings, setPotatoSite, updateSiteRule, pollDNRMatchesIfStale } from './dnr.js';
import { addTabStats, getTabStats, isCurrentDocument } from './tab-stats.js';
import { getSettings, saveSettingsLocked, validateSettings } from './settings.js';
import { getSiteKillers } from './site-killers.js';
import { withLock, _wakeReady } from './state.js';
import { statsHot, bufferIncrement, isValidCalibrationData, recordCalibration, computeCalibration, statsRateAllow, calibrationRateAllow, gcsRateAllow, getStats, resetStatsScope, addToDaily, dailySeries } from './stats.js';
import { setTabDirty } from './tabs.js';

// ---------- Messages ----------

// ========== Message Handler ==========

// True for this extension's own pages: the action popup (no sender.tab) and
// extension pages opened in a tab (options, onboarding), whose sender.tab is
// set. The frame's own URL decides — content scripts report the web page's
// URL, so they never pass, even inside a tab showing an extension page.
export const EXTENSION_ORIGIN = chrome.runtime.getURL('');
export function isExtensionPageSender(sender) {
  if (!sender) return false;
  if (sender.id && sender.id !== chrome.runtime.id) return false;
  if (sender.tab == null) return true;
  return typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
}

export function handleMessage(msg, sender, sendResponse) {
  if (!msg || !msg.type) return;

  // Defense-in-depth sender validation. Manifest has no externally_connectable
  // so web pages can't reach this handler today, but a future content-script
  // bug or message-passing refactor could expose privileged operations.
  // Extension pages (popup) have sender.tab === undefined; content scripts
  // always have sender.tab set.
  if (PRIVILEGED_MESSAGE_TYPES.has(msg.type) && !isExtensionPageSender(sender)) {
    // Intentional: no sendResponse. Chrome closes the port and the caller
    // receives "runtime.lastError: message port closed". This is the desired
    // rejection signal — we don't want to confirm which message types exist
    // or whether validation rejected vs. failed for some other reason.
    return;
  }

  if (msg.type === 'GET_SETTINGS') {
    (async () => {
      try {
        const settings = await getSettings();
        sendResponse({ settings });
      } catch (e) {
        // QA-08 — the only handler that lacked a try/catch; a storage failure
        // would leave the port open with no response until Chrome times it out.
        console.warn('[Potatofy] GET_SETTINGS failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'UPDATE_SETTINGS') {
    (async () => {
      try {
        // Read + validate + write under ONE settings lock. Callers omit
        // siteRules (managed by SET_SITE_RULE / TOGGLE_POTATO_SITE), so the
        // stored rules are kept — a whole, possibly stale, settings object
        // would otherwise overwrite a per-site change that landed while this
        // save was in flight. 1.x fields (whitelist, potatoSites), if sent, are
        // converted by validateSettings.
        const settings = await withLock('settings', async () => {
          const raw = { ...(msg.settings || {}) };
          const r = raw.siteRules;
          // Missing or malformed → keep what's stored; a bad value must never
          // wipe every site rule.
          if (!r || typeof r !== 'object' || Array.isArray(r)) raw.siteRules = (await getSettings()).siteRules;
          const validated = validateSettings(raw);
          await saveSettingsLocked(validated);
          return validated;
        });
        // H-5 / M-8 — reconcile + dynamic-rule sync + per-site sync under a single
        // dnr lock so concurrent UPDATE_SETTINGS / boost installs can't interleave.
        // BUG-104 — capture each helper's success so a real DNR/contentSettings
        // failure surfaces (as rulesOk:false) instead of always reporting success
        // once settings were merely persisted.
        let rulesOk = true;
        await withLock('dnr', async () => {
          const staticOk = await reconcileStaticRulesets(settings);
          const dynamicOk = await syncDynamicRulesLocked(settings);
          const potatoOk = await syncContentSettings();
          rulesOk = staticOk && dynamicOk && potatoOk;
        });
        // Settings ARE persisted at this point, so ok:true; a rule-sync failure
        // is reported separately so the popup doesn't roll back a saved change.
        sendResponse({ ok: true, rulesOk });
      } catch (e) {
        console.warn('[Potatofy] UPDATE_SETTINGS failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'STATS_INCREMENT' && msg.patch) {
    // Rate-limit per tab as defense-in-depth. The legitimate sender is our own
    // (now ISOLATED-world) content script; the cap bounds abuse without breaking
    // its normal debounced batches if the surface is ever reachable.
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (!statsRateAllow(tabId)) {
      sendResponse({ ok: true });
      return false;
    }
    const safe = {};
    for (const k of Object.keys(EMPTY_COUNTERS)) {
      if (k === 'realRamFreed') continue; // internal-only; written by SW, not content scripts
      const v = Number(msg.patch[k]);
      if (Number.isFinite(v) && v > 0 && v <= MAX_INCREMENT) safe[k] = Math.floor(v);
    }
    // QUALITY-08 — await the buffer write before responding (return true keeps the
    // port open). The old fire-and-forget let a follow-up GET_STATS flush the hot
    // buffer to local storage before this increment had landed, dropping it.
    (async () => {
      try { await bufferIncrement(safe); } catch (e) {}
      // "This page" counts: only from the tab's current document (see
      // isCurrentDocument). After bufferIncrement, which waits for the
      // wake-time rehydration that would otherwise overwrite this.
      if (tabId != null && isCurrentDocument(sender)) addTabStats(tabId, safe);
      sendResponse({ ok: true });
    })();
    return true;
  }

  // Counts for the popup's "this page" line. `refresh: true` (popup open) also
  // pulls fresh blocked-request matches, at most once a minute.
  if (msg.type === 'GET_TAB_STATS') {
    (async () => {
      try {
        const tabId = Number(msg.tabId);
        if (msg.refresh) await pollDNRMatchesIfStale();
        await _wakeReady;
        sendResponse({ ok: true, counts: getTabStats(tabId) });
      } catch (e) {
        console.warn('[Potatofy] GET_TAB_STATS failed:', e);
        sendResponse({ ok: false, counts: {} });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_STATS') {
    (async () => {
      try {
        await _wakeReady; // ensure calibHistory + statsHot are rehydrated
        // L9 — no flush here: the popup polls every 3s, and flushing on each poll
        // meant a storage.local write (SD card on a Pi) every few seconds while it
        // was open. Overlay the in-memory hot buffer onto the stored totals
        // instead. Under the stats-flush lock so a flush that has already
        // subtracted from statsHot but not yet written can't be read half-done.
        let daily;
        const stats = await withLock('stats-flush', async () => {
          const st = await getStats();
          for (const scope of ['session', 'lifetime']) {
            for (const k of Object.keys(EMPTY_COUNTERS)) {
              if (statsHot[k]) st[scope][k] = Math.min((st[scope][k] || 0) + statsHot[k], MAX_COUNTER_VALUE);
            }
          }
          // Today's bar includes the not-yet-flushed hot buffer too.
          const { statsDaily } = await chrome.storage.local.get('statsDaily');
          daily = dailySeries(addToDaily(statsDaily, statsHot));
          return st;
        });
        const cap = await getDeviceCapacityMB();
        const calibration = computeCalibration();
        sendResponse({
          stats,
          daily: daily.map(d => ({ ...d, savings: computeSavings(d.counters, calibration) })),
          weights: STATS_WEIGHTS,
          deviceCapacityMB: cap,
          calibration: calibration,
          savings: {
            session:  computeSavings(stats.session, calibration),
            lifetime: computeSavings(stats.lifetime, calibration)
          }
        });
      } catch (e) {
        console.warn('[Potatofy] GET_STATS failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'DISCARD_NOW') {
    (async () => {
      try {
        const count = await discardEligibleTabs({ minIdleMs: 0 });
        sendResponse({ ok: true, count });
      } catch (e) {
        console.warn('[Potatofy] DISCARD_NOW failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'RESET_STATS') {
    (async () => {
      try {
        await _wakeReady;
        await resetStatsScope(msg.scope);
        sendResponse({ ok: true });
      } catch (e) {
        console.warn('[Potatofy] RESET_STATS failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'TOGGLE_POTATO_SITE') {
    (async () => {
      try {
        const ok = await setPotatoSite(msg.host, { js: msg.js, img: msg.img });
        sendResponse({ ok });
      } catch (e) {
        console.warn('[Potatofy] TOGGLE_POTATO_SITE failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  // Replaces one host's site rule ({ paused?, overrides?, jsBlocked?,
  // imagesBlocked? }); `rule: null` deletes it. Shape and caps are enforced by
  // validateSettings inside updateSiteRule.
  if (msg.type === 'SET_SITE_RULE') {
    (async () => {
      try {
        const next = msg.rule && typeof msg.rule === 'object' ? msg.rule : {};
        const ok = await updateSiteRule(msg.host, (rule) => {
          for (const k of Object.keys(rule)) delete rule[k];
          Object.assign(rule, structuredClone(next));
        });
        sendResponse({ ok });
      } catch (e) {
        console.warn('[Potatofy] SET_SITE_RULE failed:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'BOOST_TAB') {
    // 1.1.1: tab-ephemeral. Installs a tabIds-scoped DNR rule and reloads
    // the tab. No contentSettings writes, no persisted state. The result
    // shape is { ok, reason? } — popup uses reason to surface specific
    // failures (e.g. "whitelisted").
    (async () => {
      const tabId = Number(msg.tabId);
      const host = msg.host;
      if (!Number.isFinite(tabId) || tabId < 0) {
        sendResponse({ ok: false, reason: 'invalid_tab' });
        return;
      }
      try {
        const result = await boostTab(tabId, host);
        sendResponse(result);
      } catch (e) {
        console.warn('[Potatofy] boostTab threw:', e);
        sendResponse({ ok: false, reason: 'install_failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'CLEAR_BOOST') {
    (async () => {
      try {
        const tabId = Number(msg.tabId);
        if (Number.isFinite(tabId)) await clearBoostForTab(tabId);
        sendResponse({ ok: true });
      } catch (e) {
        console.warn('[Potatofy] clearBoost threw:', e);
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_BOOST_STATUS') {
    (async () => {
      // Wait for rehydrateBoostedTabs() to finish before reading boostedTabs —
      // otherwise a query that arrives right after a SW wake can see an empty
      // map and falsely report the tab as unboosted.
      await _wakeReady;
      const tabId = Number(msg.tabId);
      sendResponse({ boosted: boostedTabs.has(tabId) });
    })();
    return true;
  }

  if (msg.type === 'GET_SITE_KILLERS') {
    (async () => {
      try {
        const killers = await getSiteKillers();
        sendResponse({ ok: true, killers });
      } catch (e) {
        console.warn('[Potatofy] getSiteKillers threw:', e);
        sendResponse({ ok: false, killers: {} });
      }
    })();
    return true;
  }

  // SEC-01: the content script now runs in the ISOLATED world, so OUR content
  // script (not a page script) is the caller here, and sender.tab / sender.url are
  // populated. Page scripts in the MAIN world cannot reach chrome.runtime, so this
  // is no longer page-reachable. We still derive the host from sender.url (not
  // msg.host) for tab senders: it's the authoritative source and closes a
  // whitelist-membership oracle if the surface ever reopens (e.g. a future
  // externally_connectable). Extension pages (popup, options) legitimately pass msg.host.
  if (msg.type === 'GET_CONTENT_SETTINGS') {
    // Keep the rate limit as cheap defense-in-depth so a tight settings-polling
    // loop can't sustain SW wake pressure on a Raspberry Pi. Budgeted per FRAME,
    // not per tab: the content script runs in every frame (all_frames +
    // match_about_blank) and each sends this once on load, so a per-tab budget
    // left every frame past the 10th on an iframe-heavy page with no settings.
    // Keyed by documentId (Chrome 106+) so each new document gets a fresh
    // budget: the top frame's frameId is always 0, so a tab that reloaded or
    // redirected 10+ times in 10s used to be refused and ran with every
    // feature off (L7). frameId remains the fallback.
    const _gcsTabId = sender && sender.tab ? sender.tab.id : null;
    const _gcsKey = _gcsTabId !== null
      ? `${_gcsTabId}:${sender.documentId || sender.frameId || 0}`
      : null;
    if (_gcsKey !== null && !gcsRateAllow(_gcsKey)) {
      sendResponse({ ok: false });
      return false;
    }
    (async () => {
      let host = '';
      let topHost = '';
      // Content scripts get their own frame's settings; extension pages (the
      // popup, or the options page in a tab) may ask about any host.
      if (sender && sender.tab != null && !isExtensionPageSender(sender)) {
        if (sender.url) {
          try { host = new URL(sender.url).hostname; } catch (e) {}
        }
        // The tab's top-level page decides whitelisting for every frame in it.
        if (sender.tab.url) {
          try { topHost = new URL(sender.tab.url).hostname; } catch (e) {}
        }
      } else if (typeof msg.host === 'string') {
        host = msg.host;
      }
      try {
        const detail = await buildContentDetail(host, topHost);
        // H2 — frames loading into an already-audible tab start exempt from the
        // timer throttle (see the onUpdated audible relay).
        detail.tabAudible = !!(sender && sender.tab && sender.tab.audible);
        sendResponse({ ok: true, detail });
      } catch (e) {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  // M1 — a content script reports that the user edited a form field / editor on
  // its page. Tab senders only; the tab id comes from the sender, not the message.
  if (msg.type === 'FORM_DIRTY') {
    if (sender && sender.tab && typeof sender.tab.id === 'number') {
      (async () => { await _wakeReady; setTabDirty(sender.tab.id, true); })();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'CALIBRATE_BANDWIDTH') {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (!calibrationRateAllow(tabId)) { sendResponse({ ok: true }); return false; }
    // PERF-10 / SEC-03 — record into the in-memory buffer only; no per-message
    // storage read-modify-write. Persisted on the periodic stats-flush alarm.
    // Await _wakeReady so we don't append to a not-yet-rehydrated buffer.
    if (isValidCalibrationData(msg.data)) {
      (async () => { await _wakeReady; recordCalibration(msg.data); })();
    }
    sendResponse({ ok: true });
    return false;
  }

  // HEAP_MEASUREMENT removed (PERF-01): the performance.memory heap-delta path was
  // statistically unsound and is gone. The content script no longer sends it.
}
