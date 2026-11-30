// Idle / memory-pressure tab discarding.

import { ALLOWED_THRESHOLDS } from '../lib/defaults.js';
import { STATS_WEIGHTS } from '../lib/stats-weights.js';
import { PRESSURE_MIN_AGE_MS } from './constants.js';
import { effectiveSiteRule } from '../lib/site-rules.js';
import { getSettings } from './settings.js';
import { withLock, _wakeReady } from './state.js';
import { bufferIncrement } from './stats.js';
import { tabLastActive, dirtyTabs } from './tabs.js';

// ---------- Tab discard ----------

// `idle` = the idle-timer path, which only discards where tab suspension is
// enabled for the tab's site (globally, or forced on by a site rule). Memory
// pressure and "Suspend now" apply everywhere except sites that opted out.
export function shouldSkipTabForDiscard(tab, activeTabIdInWindow, settings, { idle = false } = {}) {
  if (tab.active && tab.id === activeTabIdInWindow) return true;
  if (tab.pinned) return true;
  if (tab.discarded) return true;
  if (tab.audible) return true;
  // Respect a tab the user (chrome://discards) or another extension marked as
  // not discardable.
  if (tab.autoDiscardable === false) return true;
  // M1 — the user typed into this page; discarding would lose that input.
  if (dirtyTabs.has(tab.id)) return true;
  if (!tab.url) return true;
  if (tab.url.startsWith('chrome://')) return true;
  if (tab.url.startsWith('chrome-extension://')) return true;
  if (tab.url.startsWith('devtools://')) return true;
  if (tab.url.startsWith('about:')) return true;
  if (tab.url.startsWith('file://')) return true;
  let host;
  try { host = new URL(tab.url).hostname; } catch (e) { return true; }
  const site = effectiveSiteRule(host, settings.siteRules);
  // A paused site opts out of ALL Potatofy features, tab suspension included,
  // and a site rule can switch suspension off just for that site.
  if (site.paused) return true;
  const suspend = 'tabSuspendEnabled' in site.overrides ? site.overrides.tabSuspendEnabled : null;
  if (suspend === false) return true;
  if (idle && !(suspend ?? settings.tabSuspendEnabled)) return true;
  return false;
}

// True when idle suspension can apply anywhere: globally, or on a site that
// forces it on.
function idleSuspendActive(settings) {
  if (settings.tabSuspendEnabled) return true;
  return Object.values(settings.siteRules || {}).some(r => r.overrides && r.overrides.tabSuspendEnabled === true);
}

// ALARM_IDLE and ALARM_PRESSURE both fire every minute and can land at the
// same time; without a lock, checkIdleTabs() and checkMemoryPressure() could
// both gather the same candidate tabs and issue overlapping discard calls,
// double-counting tabsDiscarded/realRamFreed.
export async function discardEligibleTabs(opts) {
  // DISCARD_NOW reaches here without its own wait — the skip rules need the
  // rehydrated tabLastActive / dirtyTabs state.
  await _wakeReady;
  return withLock('discard', () => discardEligibleTabsLocked(opts));
}

// `maxCount` (optional) caps how many tabs are discarded, least-recently-active
// first — the memory-pressure path uses it to free roughly what it needs instead
// of discarding every eligible tab at once.
export async function discardEligibleTabsLocked({ minIdleMs = 0, maxCount = 0, idle = false } = {}) {
  const now = Date.now();
  const windows = await chrome.windows.getAll({ populate: true });
  const settings = await getSettings();
  // When Chrome itself isn't the focused app, no window reports focused:true,
  // which left the tab the user was just looking at unprotected. Fall back to
  // the last-focused window so its active tab stays exempt.
  let lastFocusedId = null;
  try {
    const lastFocused = await chrome.windows.getLastFocused();
    if (lastFocused) lastFocusedId = lastFocused.id;
  } catch (e) {}

  const candidates = [];
  for (const win of windows) {
    // BUG-1 — only the FOCUSED window's active tab is exempt from discard. Every
    // window has its own 'active' tab regardless of window focus, so without this
    // check the active tab of every background/minimized window was permanently
    // protected from discard too.
    const isFrontWindow = win.focused || win.id === lastFocusedId;
    const activeTab = isFrontWindow ? (win.tabs || []).find(t => t.active) : null;
    const activeId = activeTab ? activeTab.id : -1;
    for (const tab of (win.tabs || [])) {
      if (shouldSkipTabForDiscard(tab, activeId, settings, { idle })) continue;
      // QA-01 — fall back to the tab's own lastAccessed (Chrome 121+), then to
      // `now`, when we have no recorded activity. Tabs that pre-existed this SW
      // wake or were restored on browser startup have no tabLastActive entry
      // until session storage repopulates it; the old `|| 0` made (now - 0)
      // exceed any threshold, so every such tab was discarded on the first idle
      // check (~1 min after startup), ignoring the user's idle threshold.
      const lastActive = tabLastActive.get(tab.id) || tab.lastAccessed || now;
      if (minIdleMs > 0 && now - lastActive < minIdleMs) continue;
      candidates.push({ id: tab.id, lastActive });
    }
  }
  if (candidates.length === 0) return 0;
  if (maxCount > 0 && candidates.length > maxCount) {
    candidates.sort((a, b) => a.lastActive - b.lastActive);
    candidates.length = maxCount;
  }

  // Measure free memory BEFORE discard
  let memBefore = null;
  try {
    if (chrome.system && chrome.system.memory) {
      const info = await chrome.system.memory.getInfo();
      memBefore = info.availableCapacity || 0;
    }
  } catch (e) {
    console.warn('[Potatofy] Failed to measure memory before discard:', e);
  }

  // Discard tabs
  const results = await Promise.allSettled(candidates.map(c => chrome.tabs.discard(c.id)));
  // L-2 — count only tabs Chrome actually discarded. chrome.tabs.discard
  // fulfills with the updated Tab (discarded:true) on success, but can also
  // fulfill with undefined when Chrome declines to discard — those must not
  // inflate the tabsDiscarded stat.
  const discarded = results.filter(r => r.status === 'fulfilled' && r.value && r.value.discarded).length;

  // Measure free memory AFTER discard and calculate real freed RAM
  if (discarded > 0) {
    let realFreedBytes = 0;
    // PERF-02 — give the OS time to reclaim the discarded renderers' memory before
    // measuring. Querying immediately (as the old code did) catches the processes
    // mid-teardown, so availableCapacity has barely moved and realRamFreed reads ~0,
    // under-reporting the extension's single most concrete benefit.
    await new Promise(r => setTimeout(r, 750));
    try {
      if (chrome.system && chrome.system.memory && memBefore !== null) {
        const info = await chrome.system.memory.getInfo();
        const memAfter = info.availableCapacity || 0;
        // availableCapacity increases when memory is freed, so: freed = after - before
        realFreedBytes = Math.max(0, memAfter - memBefore);
      }
    } catch (e) {
      console.warn('[Potatofy] Failed to measure memory after discard:', e);
    }

    // Buffer both the discard count and real freed memory
    const increment = { tabsDiscarded: discarded };
    if (realFreedBytes > 0) {
      increment.realRamFreed = realFreedBytes;
    }
    await bufferIncrement(increment);
  }
  return discarded;
}

export async function checkIdleTabs() {
  await _wakeReady;
  const settings = await getSettings();
  if (!idleSuspendActive(settings)) return;
  const minutes = ALLOWED_THRESHOLDS.includes(Number(settings.idleThresholdMinutes))
    ? Number(settings.idleThresholdMinutes)
    : 5;
  const idleMs = Math.max(1, minutes) * 60 * 1000;
  await discardEligibleTabs({ minIdleMs: idleMs, idle: true });
}

// ---------- Memory pressure ----------

export async function getDeviceCapacityMB() {
  try {
    const s = await chrome.storage.session.get('deviceCapacityMB');
    // BUG-32 — use a presence check, not a truthiness check, so a legitimately
    // cached 0 is treated as cached rather than re-queried every call.
    if (typeof s.deviceCapacityMB === 'number') return s.deviceCapacityMB || null;
    if (!chrome.system || !chrome.system.memory) return null;
    const info = await chrome.system.memory.getInfo();
    const cap = Math.round((info.capacity || 0) / (1024 * 1024));
    await chrome.storage.session.set({ deviceCapacityMB: cap });
    return cap || null;
  } catch (e) {
    return null;
  }
}

export async function checkMemoryPressure() {
  await _wakeReady;
  const settings = await getSettings();
  if (!settings.memoryPressureEnabled) return;
  if (!chrome.system || !chrome.system.memory) return;
  try {
    const info = await chrome.system.memory.getInfo();
    const freeMB = (info.availableCapacity || 0) / (1024 * 1024);
    const absoluteMB = Number(settings.memoryPressureThresholdMB) || 500;

    // The user's MB threshold is the only trigger. A former extra
    // "free < 15-25% of RAM" rule was true almost all the time on 8-16 GB
    // machines, so tabs idle for 30s were discarded every minute whatever
    // threshold the user had picked.
    if (freeMB < absoluteMB) {
      // L1 — discard only about as many tabs as the deficit calls for (using the
      // typical-idle-tab estimate), least-recently-used first. Discarding EVERY
      // tab idle 30s+ each minute meant that on a low-RAM Pi, where free memory
      // sits below the threshold most of the time, the user's idle threshold was
      // effectively replaced by 30 seconds.
      const perTabMB = STATS_WEIGHTS.tabDiscard.ramBytes / (1024 * 1024);
      const maxCount = Math.max(1, Math.ceil((absoluteMB - freeMB) / perTabMB));
      await discardEligibleTabs({ minIdleMs: PRESSURE_MIN_AGE_MS, maxCount });
    }
  } catch (e) { console.warn('[Potatofy] checkMemoryPressure failed:', e); }
}
