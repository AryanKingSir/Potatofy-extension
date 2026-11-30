// Potatofy service worker entry: registers every event listener at top level
// (MV3 requires synchronous registration) and wires them to the sw/ modules.

import { DEFAULT_SETTINGS } from './lib/defaults.js';
import { applyPreset, suggestPreset } from './lib/presets.js';
import { EMPTY_COUNTERS } from './lib/stats-weights.js';
import { rehydrateBoostedTabs, clearBoostForTab, maybeClearBoostOnNavigation } from './sw/boost.js';
import { scheduleBroadcast } from './sw/broadcast.js';
import { ALARM_IDLE, ALARM_PRESSURE, ALARM_STATS_FLUSH, ALARM_TAB_PERSIST, ALARM_DNR_POLL } from './sw/constants.js';
import { checkIdleTabs, getDeviceCapacityMB, checkMemoryPressure } from './sw/discard.js';
import { syncDynamicRulesLocked, reconcileStaticRulesets, syncContentSettings, pollDNRMatches } from './sw/dnr.js';
import { handleMessage } from './sw/messages.js';
import { getSettings, saveSettings, migrateLegacySync, validateSettings } from './sw/settings.js';
import { resetSiteKillerCache } from './sw/site-killers.js';
import { rehydrateTabStats, resetTabStats, removeTabStats } from './sw/tab-stats.js';
import { withLock, _wakeReady, startWake } from './sw/state.js';
import { statsRateByTab, calibRateByTab, gcsRateByFrame, rehydrateStatsHot, flushStatsHotToLocal, rehydrateCalibration, flushCalibration, sweepRateLimitMaps, getStats, updateBadge } from './sw/stats.js';
import { rehydrateTabLastActive, updateTabActivity, removeTabActivity, persistTabLastActive, rehydrateDirtyTabs, setTabDirty } from './sw/tabs.js';

// ---------- Alarms ----------

async function setupAlarms() {
  // QA-06 / PERF-09 — chrome.alarms clamps any period < 1 min to 1 min in PACKAGED
  // builds, so the old sub-minute cadences (0.25 / 0.5) were a fiction in
  // production. Use honest >=1 min periods. PERF-12 — ALARM_TAB_PERSIST is gone:
  // tab activity is persisted event-driven (schedulePersistTabLastActive), so the
  // SW no longer wakes every minute just to write it. Net: 4 alarms, all 1 min.
  const desired = {
    [ALARM_IDLE]:        { periodInMinutes: 1 },
    [ALARM_STATS_FLUSH]: { periodInMinutes: 1 },
    [ALARM_DNR_POLL]:    { periodInMinutes: 1 },
    [ALARM_PRESSURE]:    { periodInMinutes: 1 },
  };
  // Clear an obsolete ALARM_TAB_PERSIST left over from an upgraded install so it
  // doesn't keep waking the worker with no handler.
  try { await chrome.alarms.clear(ALARM_TAB_PERSIST); } catch (e) {}
  for (const [name, opts] of Object.entries(desired)) {
    const existing = await chrome.alarms.get(name);
    // L-5 — recreate when the period changed across an extension upgrade.
    // Previously an existing alarm was left untouched, so a new version's
    // cadence wouldn't take effect until the extension was reinstalled.
    if (!existing || existing.periodInMinutes !== opts.periodInMinutes) {
      try { await chrome.alarms.create(name, opts); } catch (e) {
        console.warn('[Potatofy] failed to create alarm:', name, e);
      }
    }
  }
}

// ---------- Lifecycle ----------

async function bootstrap(isStartup, installReason) {
  // QA-07 — register alarms FIRST, in their own try/catch, so a failure in any
  // later step (migration, settings read, DNR sync) can't leave the extension
  // with no background tasks at all (tab suspension, stats flush, DNR poll, memory
  // pressure all dead). Alarms don't depend on settings, so ordering them first
  // is safe.
  try { await setupAlarms(); } catch (e) { console.warn('[Potatofy] setupAlarms failed:', e); }

  // Settings already on this device = someone who has used Potatofy before,
  // whatever reason Chrome reports (an unpacked copy loaded from a new folder
  // arrives as 'install' with its old storage intact).
  const returningUser = !!(await chrome.storage.local.get('settings')).settings;
  await migrateLegacySync();
  // A first install with nothing stored (and nothing imported from cloud sync
  // above) starts from the preset suggested for this device's RAM.
  const freshInstall = installReason === 'install' &&
    !(await chrome.storage.local.get('settings')).settings;
  // H-4 — wait for in-memory state (boostedTabs, tabLastActive, statsHot) to
  // rehydrate before saveSettings fires a storage.onChanged broadcast and before
  // any early GET_BOOST_STATUS query, so neither observes empty state.
  await _wakeReady;
  let settings = await getSettings();
  if (freshInstall) settings = applyPreset(settings, suggestPreset(await getDeviceCapacityMB()));
  if (!isStartup) {
    // Rewrites 1.x settings (whitelist/potatoSites) in the 2.0 siteRules shape
    // and normalizes everything else (L4).
    await saveSettings(validateSettings({ ...DEFAULT_SETTINGS, ...settings }));
  }
  // H-5 / M-8 — run the static-ruleset reconcile, dynamic-rule sync, and
  // per-site contentSettings sync under a SINGLE dnr lock acquisition. Splitting
  // them across separate locks left windows where a concurrent UPDATE_SETTINGS
  // could interleave and then be overwritten by bootstrap's later sync.
  //
  // NEW-BUG-2 — reconcileStaticRulesets previously received the pre-saveSettings
  // snapshot while syncDynamicRulesLocked/syncContentSettings called getSettings()
  // internally and saw the post-save state. Re-read inside the lock so all three
  // functions operate on the same settings version.
  await withLock('dnr', async () => {
    const current = await getSettings();
    await reconcileStaticRulesets(current);
    await syncDynamicRulesLocked(current);
    await syncContentSettings();
  });
  await getDeviceCapacityMB();
  if (isStartup) {
    // Restored tabs begin loading and sending stat messages concurrently with
    // startup — serialize this read-modify-write with the stats-flush lock so
    // a concurrent flush can't interleave and lose freshly-buffered counts.
    await withLock('stats-flush', async () => {
      const stats = await getStats();
      stats.session = { ...EMPTY_COUNTERS, since: Date.now() };
      await chrome.storage.local.set({ stats });
    });
  }
  updateBadge();
  if (!isStartup) {
    try { await maybeShowOnboarding(installReason, returningUser); }
    catch (e) { console.warn('[Potatofy] could not open the welcome page:', e); }
  }
}

// Opens the welcome page for a new user, or What's New for a returning one
// after an install/update into a new major version — once per major version
// (an uninstall clears the marker along with everything else in storage).
async function maybeShowOnboarding(reason, returningUser) {
  if (reason !== 'install' && reason !== 'update') return;
  const major = String(chrome.runtime.getManifest().version || '').split('.')[0];
  const { onboardingShownMajor } = await chrome.storage.local.get('onboardingShownMajor');
  if (onboardingShownMajor === major) return;
  await chrome.storage.local.set({ onboardingShownMajor: major });
  const mode = returningUser ? 'update' : 'install';
  await chrome.tabs.create({ url: chrome.runtime.getURL(`onboarding/onboarding.html?mode=${mode}`) });
}

// Every SW wake re-runs this top-level. Kick off rehydration eagerly so
// alarm handlers awaiting _wakeReady get fresh in-memory state. bootstrap()
// awaits _wakeReady before proceeding, so rehydration is guaranteed to have
// run before any of bootstrap's own code executes.
startWake(async () => {
  await rehydrateTabLastActive();
  await rehydrateStatsHot();
  await rehydrateBoostedTabs();
  await rehydrateCalibration();
  await rehydrateDirtyTabs();
  await rehydrateTabStats();
});

chrome.runtime.onInstalled.addListener((details) => {
  // An extension update can ship a new rules/site-killers.json while the SW
  // stays alive across the update; without this, the stale cached version
  // would keep serving until the next SW restart.
  resetSiteKillerCache();
  bootstrap(false, details && details.reason).catch(e => console.error('[Potatofy] bootstrap (install) failed:', e));
});
chrome.runtime.onStartup.addListener(() => {
  bootstrap(true).catch(e => console.error('[Potatofy] bootstrap (startup) failed:', e));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  // QA-11 — each handler is async; attach .catch so a storage/API rejection
  // surfaces as a log instead of an unhandled promise rejection (which can flag
  // the worker as unstable). ALARM_TAB_PERSIST removed (PERF-12): tab activity is
  // now persisted event-driven via schedulePersistTabLastActive().
  let p;
  if (alarm.name === ALARM_IDLE)             p = checkIdleTabs();
  else if (alarm.name === ALARM_PRESSURE)    p = checkMemoryPressure();
  else if (alarm.name === ALARM_STATS_FLUSH) {
    sweepRateLimitMaps();
    p = Promise.all([flushStatsHotToLocal(), flushCalibration()]);
  }
  else if (alarm.name === ALARM_DNR_POLL)    p = pollDNRMatches();
  if (p && typeof p.catch === 'function') {
    p.catch(e => console.warn('[Potatofy] alarm', alarm.name, 'failed:', e));
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  updateTabActivity(activeInfo.tabId);
});

// tabLastActive is only stamped on tab activation, so the active tab of a window
// the user just LEFT still carried its (possibly long-ago) activation time and
// was discarded on the next idle check — even while visible side-by-side.
// Stamp the previously focused window's active tab at the moment it loses
// focus. The previous window id lives in session storage because the SW's
// memory doesn't survive suspension.
chrome.windows.onFocusChanged.addListener((windowId) => {
  (async () => {
    const { focusedWindowId } = await chrome.storage.session.get('focusedWindowId');
    if (typeof focusedWindowId === 'number' && focusedWindowId !== windowId) {
      const [prevTab] = await chrome.tabs.query({ active: true, windowId: focusedWindowId });
      if (prevTab) updateTabActivity(prevTab.id);
    }
    // WINDOW_ID_NONE (Chrome lost focus) isn't stored: the last-focused-window
    // fallback in discardEligibleTabsLocked already protects that window.
    if (windowId !== chrome.windows.WINDOW_ID_NONE) {
      await chrome.storage.session.set({ focusedWindowId: windowId });
    }
  })().catch(e => console.warn('[Potatofy] onFocusChanged failed:', e));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    // New document — any unsaved-edit flag belonged to the previous page.
    // After _wakeReady so the wake-time rehydrate can't restore the stale flag.
    _wakeReady.then(() => {
      setTabDirty(tabId, false);
      resetTabStats(tabId); // "this page" counts start over
    });
    // BUG-107 — only treat a load as user activity if the tab is actually
    // focused; otherwise a self-reloading background tab (meta-refresh,
    // polling dashboard) keeps resetting tabLastActive forever and is never
    // considered idle for discard.
    chrome.tabs.get(tabId).then(tab => {
      if (tab && tab.active) updateTabActivity(tabId);
    }).catch(e => {});
  }
  // H2 — tell every frame the tab is playing audio so the MAIN-world timer
  // throttle exempts it (calls, music players). The content script keeps the
  // exemption for the rest of the document's life; GET_CONTENT_SETTINGS covers
  // frames that load while the tab is already audible.
  if (changeInfo.audible === true) {
    chrome.tabs.sendMessage(tabId, { type: 'POTATOFY_AUDIBLE' }).catch(() => {});
  }
  // Auto-clear boost when the user navigates the tab to a different host.
  if (changeInfo.url) {
    maybeClearBoostOnNavigation(tabId, changeInfo.url)
      .catch(e => console.warn('[Potatofy] maybeClearBoostOnNavigation failed:', e));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  removeTabActivity(tabId);
  _wakeReady.then(() => {
    setTabDirty(tabId, false);
    removeTabStats(tabId);
  });
  // QA-11 — clearBoostForTab is async; catch so a teardown rejection doesn't
  // become an unhandled promise rejection.
  clearBoostForTab(tabId).catch(e => console.warn('[Potatofy] clearBoostForTab failed:', e));
  // H-2 — drop the per-tab rate-limit entries so neither Map can grow
  // unbounded across a long session of opening/closing tabs.
  statsRateByTab.delete(tabId);
  calibRateByTab.delete(tabId);
  for (const key of gcsRateByFrame.keys()) {
    if (key.startsWith(tabId + ':')) gcsRateByFrame.delete(key);
  }
});

chrome.runtime.onSuspend.addListener(() => {
  // MV3 can still kill the worker mid-await here — onSuspend is best-effort,
  // not a reliable flush point — but awaiting (and including the previously
  // missing flushCalibration call) at least gives pending writes a chance to
  // land instead of guaranteeing they're dropped.
  Promise.all([persistTabLastActive(), flushStatsHotToLocal(), flushCalibration()])
    .catch(e => console.warn('[Potatofy] onSuspend flush failed:', e));
});

chrome.runtime.onMessage.addListener(handleMessage);

// When settings change (popup toggle, sync, direct storage write), push the
// new per-host detail to every active content script. This replaces the
// chrome.storage.onChanged + CustomEvent path that the old isolated-world
// bridge used.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.settings) return;
  scheduleBroadcast();
});
