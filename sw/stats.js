// Stat counters, bandwidth calibration, rate limits and the badge.

import { EMPTY_COUNTERS, median } from '../lib/stats-weights.js';
import { MAX_CALIBRATION_BYTES, MAX_COUNTER_VALUE } from './constants.js';
import { withLock, _wakeReady } from './state.js';

// Per-tab rate limit for STATS_INCREMENT (defense-in-depth; the legitimate sender
// is our own ISOLATED-world content script). Cap each tab to STATS_RATE_MAX
// messages per STATS_RATE_WINDOW_MS. Excess is dropped silently so a caller
// cannot infer the rate limit and adapt to it.
export const STATS_RATE_WINDOW_MS = 10_000;
export const STATS_RATE_MAX = 500;
export const statsRateByTab = new Map(); // tabId -> { windowStart, count }
export const calibRateByTab = new Map(); // tabId -> { windowStart, count } — separate budget for calibration/heap
export const gcsRateByFrame = new Map(); // "tabId:frameId" -> { windowStart, count } — GET_CONTENT_SETTINGS only,
                                   // so a calibration-heavy page can't exhaust the shared calibration
                                   // budget and starve feature initialization for the rest of the window
export const GCS_RATE_MAX = 10; // per frame: should only fire once per frame load; 10 gives generous headroom

// ---------- Stats ----------

export const statsHot = { ...EMPTY_COUNTERS };
export let statsHotRehydrated = false;

export async function rehydrateStatsHot() {
  try {
    const s = await chrome.storage.session.get(['statsHot', 'statsPendingFlush']);
    if (s.statsHot) {
      for (const k of Object.keys(s.statsHot)) {
        if (k in EMPTY_COUNTERS) {
          const v = s.statsHot[k];
          statsHot[k] = Number.isFinite(v) ? v : 0;
        }
      }
    }
    // A flush was in flight when the worker died (see flushStatsHotToLocal).
    // Its amounts were already subtracted from the mirrored statsHot; if the
    // stats write never landed (stored flushSeq != the marker's), put them back
    // so they aren't lost — and if it did land, don't re-add (no double count).
    const p = s.statsPendingFlush;
    if (p && p.flushed && typeof p.flushed === 'object') {
      const { stats } = await chrome.storage.local.get('stats');
      if (!stats || stats.flushSeq !== p.seq) {
        for (const k of Object.keys(p.flushed)) {
          const v = p.flushed[k];
          if (k in EMPTY_COUNTERS && Number.isFinite(v) && v > 0) {
            statsHot[k] = Math.min((statsHot[k] || 0) + v, MAX_COUNTER_VALUE);
          }
        }
      }
      await chrome.storage.session.set({ statsHot });
      await chrome.storage.session.remove('statsPendingFlush');
    }
  } catch (e) { console.warn('[Potatofy] rehydrateStatsHot failed:', e); }
  statsHotRehydrated = true;
}

export async function bufferIncrement(patch) {
  // QA-03 — wait for the wake-time rehydration to finish before touching statsHot,
  // so two increments racing right after a SW wake don't both run rehydrateStatsHot
  // in parallel (the slower write clobbering the faster). _wakeReady already runs
  // rehydrateStatsHot once on every wake; awaiting it makes the guard below a
  // no-op on the hot path while closing the cold-start race.
  await _wakeReady;
  if (!statsHotRehydrated) await rehydrateStatsHot();
  let any = false;
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (!v) continue;
    // 1.1.3 — clamp to MAX_COUNTER_VALUE so sustained abuse cannot drive
    // a counter to MAX_SAFE_INTEGER or exhaust storage quota over a long run.
    statsHot[k] = Math.min((statsHot[k] || 0) + v, MAX_COUNTER_VALUE);
    any = true;
  }
  if (any) scheduleStatsHotPersist();
}

// PERF-01 — coalesce the statsHot → storage.session mirror instead of writing on
// every increment (many tabs → many LevelDB writes/sec on a Pi SD card). The
// in-memory statsHot stays authoritative; a pending setTimeout keeps the SW
// alive until it fires (same pattern as schedulePersistTabLastActive), so the
// mirror still lands before suspension.
export let statsHotPersistTimer = null;
export function scheduleStatsHotPersist() {
  if (statsHotPersistTimer) return;
  statsHotPersistTimer = setTimeout(() => {
    statsHotPersistTimer = null;
    chrome.storage.session.set({ statsHot })
      .catch(e => console.warn('[Potatofy] statsHot persist failed:', e));
  }, 1000);
}

// ---------- Daily history (options page chart) ----------
// statsDaily = { 'YYYY-MM-DD' (local date): counters }, last DAILY_DAYS days.

export const DAILY_DAYS = 30;

export function dayKey(d = new Date()) {
  return d.toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
}

// Adds `amounts` to today's bucket and drops days older than DAILY_DAYS.
export function addToDaily(daily, amounts, now = new Date()) {
  const out = { ...(daily && typeof daily === 'object' ? daily : {}) };
  const key = dayKey(now);
  const bucket = { ...(out[key] || {}) };
  for (const [k, v] of Object.entries(amounts)) {
    if (k in EMPTY_COUNTERS && Number.isFinite(v) && v > 0) bucket[k] = Math.min((bucket[k] || 0) + v, MAX_COUNTER_VALUE);
  }
  out[key] = bucket;
  const oldest = new Date(now);
  oldest.setDate(oldest.getDate() - (DAILY_DAYS - 1));
  const cutoff = dayKey(oldest);
  for (const k of Object.keys(out)) if (k < cutoff) delete out[k];
  return out;
}

// The last DAILY_DAYS days, oldest first, with empty days as {}.
export function dailySeries(daily, now = new Date()) {
  const out = [];
  for (let i = DAILY_DAYS - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const key = dayKey(d);
    out.push({ day: key, counters: { ...((daily && daily[key]) || {}) } });
  }
  return out;
}

export async function flushStatsHotToLocal() {
  // #6 — same guard as bufferIncrement (QA-03): an alarm-woken flush must not
  // run its own rehydrateStatsHot() concurrently with _wakeReady's, or the
  // slower one overwrites statsHot with the pre-flush snapshot (double count).
  await _wakeReady;
  return withLock('stats-flush', async () => {
    if (!statsHotRehydrated) await rehydrateStatsHot();
    let any = false;
    for (const k of Object.keys(statsHot)) if (statsHot[k]) { any = true; break; }
    if (!any) return;
    const { stats, statsDaily } = await chrome.storage.local.get(['stats', 'statsDaily']);
    const now = Date.now();
    const s = stats || {
      session: { ...EMPTY_COUNTERS, since: now },
      lifetime: { ...EMPTY_COUNTERS, since: now }
    };
    if (!s.session) s.session = { ...EMPTY_COUNTERS, since: now };
    if (!s.lifetime) s.lifetime = { ...EMPTY_COUNTERS, since: now };
    // Accumulate into a temp object; the amounts are subtracted from statsHot
    // before the write and added back if it fails (quota exhaustion etc.).
    const flushed = {};
    for (const k of Object.keys(statsHot)) {
      const v = statsHot[k];
      if (!v) continue;
      // M-4 / SEC-2 — clamp the persistent accumulation at MAX_COUNTER_VALUE.
      // bufferIncrement caps the hot buffer, but the flush had no ceiling, so
      // sustained STATS_INCREMENT abuse across tabs/SW restarts could drift a
      // stored counter past Number.MAX_SAFE_INTEGER and corrupt displayed values.
      s.session[k]  = Math.min((s.session[k]  || 0) + v, MAX_COUNTER_VALUE);
      s.lifetime[k] = Math.min((s.lifetime[k] || 0) + v, MAX_COUNTER_VALUE);
      flushed[k] = v;
    }
    // Crash safety: the session mirror of statsHot and the stats write live in
    // different storage areas, so a worker killed between the two writes used to
    // re-flush the same amounts on the next wake (double count). Subtract the
    // flushed amounts up front — so every later mirror write is already net of
    // them — and leave a marker tagged with this flush's sequence number;
    // rehydrateStatsHot() compares it against the stored flushSeq to tell whether
    // the stats write landed. Subtracting (not zeroing) keeps any concurrent
    // bufferIncrement() that lands during the awaits below.
    const seq = (Number(s.flushSeq) || 0) + 1;
    s.flushSeq = seq;
    for (const k of Object.keys(flushed)) statsHot[k] = Math.max(0, (statsHot[k] || 0) - flushed[k]);
    const addBack = () => {
      for (const k of Object.keys(flushed)) {
        statsHot[k] = Math.min((statsHot[k] || 0) + flushed[k], MAX_COUNTER_VALUE);
      }
    };
    try {
      await chrome.storage.session.set({ statsHot, statsPendingFlush: { seq, flushed } });
    } catch (e) {
      addBack();
      console.warn('[Potatofy] stats flush marker write failed:', e && e.message ? e.message : e);
      return;
    }
    try {
      // One write, so the totals and the daily history can't disagree.
      await chrome.storage.local.set({ stats: s, statsDaily: addToDaily(statsDaily, flushed) });
    } catch (e) {
      // 1.1.3 — surface quota-exhaustion failures instead of swallowing.
      console.warn('[Potatofy] stats flush failed:', e && e.message ? e.message : e);
      addBack();
      try {
        await chrome.storage.session.set({ statsHot });
        await chrome.storage.session.remove('statsPendingFlush');
      } catch (e2) {}
      return;
    }
    try { await chrome.storage.session.remove('statsPendingFlush'); } catch (e) {}
    updateBadge();
  });
}

// Phase 2 — validates that calibration data from content script has the
// expected shape before writing to storage.
export function isValidCalibrationData(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  for (const k of ['trackers', 'fonts', 'scripts', 'images']) {
    if (!Number.isFinite(d[k]) || d[k] < 0 || d[k] > MAX_CALIBRATION_BYTES) return false;
  }
  return true;
}

// ---------- Bandwidth calibration (in-memory buffer) ----------
// PERF-10 / SEC-03 / QA-17 — calibration samples previously hit chrome.storage on
// EVERY message (constant LevelDB I/O on a Pi SD card) via an UNLOCKED
// read-modify-write (lost updates under multi-tab concurrency), and pushed
// ZERO-valued categories that decayed real samples out of a single shared
// 100-entry window. Now: per-category in-memory rolling windows holding only
// non-zero samples, persisted to storage on the periodic stats-flush alarm.
export const CALIB_CATEGORIES = ['trackers', 'fonts', 'scripts', 'images'];
export const CALIB_MAX = 100;
export const calibHistory = { trackers: [], fonts: [], scripts: [], images: [] };
export let calibDirty = false;
// Bumped on every recordCalibration() call that sets calibDirty; lets
// flushCalibration() detect whether a new sample arrived while its write
// was in flight, so it doesn't clear calibDirty out from under that sample.
export let calibVersion = 0;

export async function rehydrateCalibration() {
  try {
    const s = await chrome.storage.local.get('calibrationHistory');
    const h = s.calibrationHistory;
    if (h && typeof h === 'object' && !Array.isArray(h)) {
      for (const cat of CALIB_CATEGORIES) {
        if (Array.isArray(h[cat])) {
          calibHistory[cat] = h[cat].filter(x => Number.isFinite(x) && x > 0).slice(-CALIB_MAX);
        }
      }
    }
  } catch (e) { console.warn('[Potatofy] rehydrateCalibration failed:', e); }
}

export function recordCalibration(data) {
  // QA-17 — append only NON-ZERO samples, with a separate window per category so
  // a rarely-loaded category (e.g. fonts) can't flush other categories' real
  // samples out of a shared window.
  let changed = false;
  for (const cat of CALIB_CATEGORIES) {
    const v = data[cat];
    if (Number.isFinite(v) && v > 0) {
      const arr = calibHistory[cat];
      arr.push(v);
      if (arr.length > CALIB_MAX) arr.shift();
      changed = true;
    }
  }
  if (changed) { calibDirty = true; calibVersion++; }
}

export function computeCalibration() {
  let any = false;
  const out = {};
  for (const cat of CALIB_CATEGORIES) {
    // null (not median([]) === 0) for a category with no samples, so
    // computeSavings' `??` falls back to the heuristic weight instead of
    // valuing every blocked request in that category at 0 bytes. Trackers in
    // particular rarely get samples: the static rules block them from loading.
    if (calibHistory[cat].length > 0) {
      out[cat] = median(calibHistory[cat]);
      any = true;
    } else {
      out[cat] = null;
    }
  }
  if (!any) return null;
  out.lastUpdated = Date.now();
  return out;
}

export async function flushCalibration() {
  if (!calibDirty) return;
  const versionAtStart = calibVersion;
  try {
    await chrome.storage.local.set({
      calibrationHistory: { ...calibHistory },
      calibratedBandwidth: computeCalibration()
    });
    // Only clear calibDirty if no new sample arrived (via recordCalibration)
    // while the write above was in flight — otherwise that sample's dirty
    // flag would be wiped even though it wasn't included in this write.
    if (calibVersion === versionAtStart) calibDirty = false;
  } catch (e) {
    console.warn('[Potatofy] calibration flush failed:', e && e.message ? e.message : e);
  }
}

// 1.1.3 — per-tab rate limiter for STATS_INCREMENT. Returns true if the call
// is within the per-tab budget; false drops silently. Pages that probe should
// observe identical no-op behavior whether they were below or above the cap.
export function statsRateAllow(tabId) {
  if (tabId == null) return true; // popup/test calls (no tab) are unmetered
  const now = Date.now();
  const entry = statsRateByTab.get(tabId);
  if (!entry || now - entry.windowStart > STATS_RATE_WINDOW_MS) {
    statsRateByTab.set(tabId, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= STATS_RATE_MAX) return false;
  entry.count++;
  return true;
}

// Separate rate-limit bucket for CALIBRATE_BANDWIDTH so a burst of DOM-mutation
// stats can't exhaust the shared STATS_INCREMENT budget and drop calibration data.
export function calibrationRateAllow(tabId) {
  if (tabId == null) return true;
  const now = Date.now();
  const entry = calibRateByTab.get(tabId);
  if (!entry || now - entry.windowStart > STATS_RATE_WINDOW_MS) {
    calibRateByTab.set(tabId, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= STATS_RATE_MAX) return false;
  entry.count++;
  return true;
}

// GET_CONTENT_SETTINGS gets its own low-budget bucket (was sharing calibRateByTab
// with CALIBRATE_BANDWIDTH — a calibration-heavy page could exhaust the 500/10s
// budget and starve GET_CONTENT_SETTINGS, blocking feature initialization for the
// rest of the window). It should only fire once per page load, so the budget is
// deliberately much smaller.
export function gcsRateAllow(frameKey) {
  if (frameKey == null) return true;
  const now = Date.now();
  const entry = gcsRateByFrame.get(frameKey);
  if (!entry || now - entry.windowStart > STATS_RATE_WINDOW_MS) {
    gcsRateByFrame.set(frameKey, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= GCS_RATE_MAX) return false;
  entry.count++;
  return true;
}

// MEM-01 — tabs.onRemoved misses tab IDs retired by discard/prerender
// replacement (tabs.onReplaced), so sweep any entry whose window has expired.
// An expired entry carries no state the *Allow() functions would use anyway.
export function sweepRateLimitMaps() {
  const now = Date.now();
  for (const map of [statsRateByTab, calibRateByTab, gcsRateByFrame]) {
    for (const [tabId, entry] of map) {
      if (now - entry.windowStart > STATS_RATE_WINDOW_MS) map.delete(tabId);
    }
  }
}

export async function getStats() {
  const data = await chrome.storage.local.get('stats');
  const now = Date.now();
  const stats = data.stats || {
    session: { ...EMPTY_COUNTERS, since: now },
    lifetime: { ...EMPTY_COUNTERS, since: now }
  };
  if (!stats.session)  stats.session  = { ...EMPTY_COUNTERS, since: now };
  if (!stats.lifetime) stats.lifetime = { ...EMPTY_COUNTERS, since: now };
  return stats;
}

export async function resetStatsScope(scope) {
  if (scope !== 'session' && scope !== 'lifetime') return;
  // flushStatsHotToLocal() acquires and releases the 'stats-flush' lock
  // internally, so re-acquiring it here for the whole function (instead of
  // just around the reset write) would deadlock — use a plain nested call for
  // the flush, then hold the lock ourselves for the read-modify-write below
  // so a concurrent alarm-triggered flush can't race it.
  await flushStatsHotToLocal();
  await withLock('stats-flush', async () => {
    const stats = await getStats();
    stats[scope] = { ...EMPTY_COUNTERS, since: Date.now() };
    // The daily history is part of the all-time record.
    await chrome.storage.local.set(scope === 'lifetime' ? { stats, statsDaily: {} } : { stats });
  });
  updateBadge();
}

// ---------- Badge ----------

export let badgeUpdateRunning = false;
export let badgeUpdateQueued = false;

export function updateBadge() {
  // One update at a time so overlapping calls can't resolve out of order — but
  // a call that arrives mid-update is queued and re-run afterwards instead of
  // dropped. Dropping it left the badge showing pre-reset counts after Reset
  // (the in-flight update had read the stats before the reset write).
  if (badgeUpdateRunning) { badgeUpdateQueued = true; return; }
  badgeUpdateRunning = true;
  Promise.resolve().then(async () => {
    try {
      const stats = await getStats();
      const total =
        (stats.session.blockedRequests || 0) +
        (stats.session.blockedFonts || 0) +
        (stats.session.tabsDiscarded || 0) +
        (stats.session.thirdPartyScriptsBlocked || 0) +
        (stats.session.thirdPartyImagesBlocked || 0) +
        (stats.session.mediaBlocked || 0);
      await chrome.action.setBadgeBackgroundColor({ color: '#4caf50' });
      await chrome.action.setBadgeText({ text: total > 0 ? abbreviateCount(total) : '' });
    } catch (e) {
    } finally {
      badgeUpdateRunning = false;
      if (badgeUpdateQueued) {
        badgeUpdateQueued = false;
        updateBadge();
      }
    }
  });
}

export function abbreviateCount(n) {
  // Keep the badge text at 4 characters or fewer — Chrome truncates longer
  // text, and e.g. "10.0k"/"1000k" (5 chars) were getting cut off.
  if (n < 1000)    return String(n);
  if (n < 9950)    return (n / 1000).toFixed(1) + 'k';
  if (n < 999500)  return Math.round(n / 1000) + 'k';
  if (n < 9950000) return (n / 1000000).toFixed(1) + 'M';
  return Math.round(n / 1000000) + 'M';
}
