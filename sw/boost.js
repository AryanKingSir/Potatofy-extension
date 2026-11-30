// Boost: temporary tab-scoped 3rd-party blocking.

import { normalizeHost } from '../lib/formatters.js';
import { BOOST_RULE_BASE } from './constants.js';
import { buildThirdPartyBlockRule } from './dnr.js';
import { isSitePaused } from '../lib/site-rules.js';
import { isValidInitiatorDomain } from './hosts.js';
import { getSettings } from './settings.js';
import { withLock, _wakeReady } from './state.js';

// ---------- BOOST — tab-ephemeral aggressive blocking (1.1.1 rewrite) ----------
// Stores per-tab rule IDs in memory and session storage. On tab close OR
// navigation away from the boosted host, rules are torn down. Each boost
// installs 3 consecutive rules: image(+0), script(+1), media(+2), using a
// 33-slot ring within [30000, 30098] (3 IDs per slot).

export const boostedTabs = new Map(); // tabId → { ruleIds: [id, id+1, id+2], host }
// Start at -3 so the first nextBoostRuleIds() call lands on slot 0
// ([30000, 30001, 30002]). A 0 init would skip slot 0 entirely on fresh starts
// yet allow rehydrateBoostedTabs to restore something at slot 0 — the
// resulting mismatch would mark a live restored entry as an orphan.
export let boostRuleCounter = -3;
export let boostedTabsDirty = false;

export function nextBoostRuleIds() {
  // 33-slot ring of 3-ID groups inside [30000, 30098]. BOOST_RULE_BASE (30000)
  // is divisible by 3, so ruleId % 3 reliably encodes resource type:
  // 0 → image, 1 → script, 2 → media. Returns { ids, evictedIds } — when all
  // 33 slots are held by live boosts the oldest entry is evicted from the map
  // and its rule IDs are returned so the caller folds them into the install's
  // removeRuleIds (avoids "rule already exists" failures and races).
  for (let attempts = 0; attempts < 33; attempts++) {
    boostRuleCounter = (boostRuleCounter + 3) % 99;
    const base = BOOST_RULE_BASE + boostRuleCounter;
    let inUse = false;
    for (const v of boostedTabs.values()) {
      if (v.ruleIds && v.ruleIds[0] === base) { inUse = true; break; }
    }
    if (!inUse) return { ids: [base, base + 1, base + 2], evictedIds: [] };
  }
  // 1.1.3 — All 33 slots held. Evict the least-recently-boosted entry AND
  // reuse its own base offset for the new allocation. The previous
  // code advanced boostRuleCounter by +3 after 33 iterations, which lands on
  // (pre_loop + 3) % 99 — typically slot 0, even when the evicted slot was
  // slot K ≠ 0. That caused "rule already exists" failures after a SW
  // rehydration where the oldest Map entry was not at slot 0 (Code.HIGH.5).
  // #16 — evict the least-recently BOOSTED entry (by its `at` stamp), not the
  // first in Map order: a re-boost updates its key in place without moving it,
  // and the session-storage round-trip re-orders keys by ascending tab id.
  let oldestKey;
  let oldestAt = Infinity;
  for (const [k, v] of boostedTabs) {
    const at = Number(v && v.at) || 0;
    if (at < oldestAt) { oldestAt = at; oldestKey = k; }
  }
  let evictedIds = [];
  if (oldestKey !== undefined) {
    const info = boostedTabs.get(oldestKey);
    if (info && Array.isArray(info.ruleIds)) evictedIds = info.ruleIds;
    boostedTabs.delete(oldestKey);
    boostedTabsDirty = true;
  }
  let base;
  if (evictedIds.length > 0) {
    base = evictedIds[0];
    boostRuleCounter = base - BOOST_RULE_BASE;
  } else {
    boostRuleCounter = (boostRuleCounter + 3) % 99;
    base = BOOST_RULE_BASE + boostRuleCounter;
  }
  return { ids: [base, base + 1, base + 2], evictedIds };
}

export async function persistBoostedTabs() {
  if (!boostedTabsDirty) return;
  const obj = {};
  for (const [k, v] of boostedTabs) obj[String(k)] = v;
  try {
    await chrome.storage.session.set({ boostedTabs: obj });
    boostedTabsDirty = false; // only clear after the write succeeds
  } catch (e) { console.warn('[Potatofy] persistBoostedTabs failed:', e); }
}

export async function rehydrateBoostedTabs() {
  try {
    const s = await chrome.storage.session.get('boostedTabs');
    const obj = s.boostedTabs || {};
    boostedTabs.clear();
    for (const [k, v] of Object.entries(obj)) {
      const tabId = Number(k);
      if (Number.isFinite(tabId) && tabId >= 0 && v && Array.isArray(v.ruleIds) &&
          typeof v.host === 'string' && isValidInitiatorDomain(v.host)) {
        const validRuleIds = v.ruleIds.filter(
          id => Number.isInteger(id) && id >= BOOST_RULE_BASE && id < BOOST_RULE_BASE + 100
        );
        if (validRuleIds.length !== v.ruleIds.length) continue;
        boostedTabs.set(tabId, v);
        // M-7 — bias boostRuleCounter toward the highest restored slot so the
        // next allocation tends to start beyond live entries. This is a hint,
        // not a guarantee of contiguity: nextBoostRuleIds() still scans the ring
        // and skips any slot already held in boostedTabs, so a non-contiguous
        // restore (e.g. slots 0 and 32 live) is handled correctly regardless.
        for (const id of v.ruleIds) {
          const offset = id - BOOST_RULE_BASE;
          if (offset >= 0 && offset < 99) {
            const base = offset - (offset % 3);
            if (base > boostRuleCounter) boostRuleCounter = base;
          }
        }
      }
    }
    // GC orphaned boost rules not represented in the restored map.
    const allRuleIds = new Set([...boostedTabs.values()].flatMap(v => v.ruleIds));
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    const orphanIds = existing
      .filter(r => r.id >= BOOST_RULE_BASE && r.id < BOOST_RULE_BASE + 100 && !allRuleIds.has(r.id))
      .map(r => r.id);
    if (orphanIds.length > 0) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: orphanIds, addRules: [] });
    }
  } catch (e) { console.warn('[Potatofy] rehydrateBoostedTabs failed:', e); }
}

export async function boostTab(tabId, host) {
  if (typeof tabId !== 'number' || tabId < 0) return { ok: false, reason: 'invalid_tab' };
  if (!isValidInitiatorDomain(host)) return { ok: false, reason: 'invalid_host' };
  await _wakeReady;

  return withLock('dnr', async () => {
    // M-2 — verify that the tab claimed by `tabId` is actually on `host` INSIDE
    // the lock, immediately before the rule install. Doing this outside the lock
    // left a TOCTOU window where the tab could navigate between the check and the
    // install, so boost rules (and the stored info.host that navigation-clear
    // keys off) could end up bound to the wrong site. chrome.tabs.get failure is
    // a soft-pass — a non-existent tab's tabIds-scoped DNR rule is a harmless
    // no-op, and we still want the whitelist / install_failed paths to surface.
    // Normalized once and reused below both for the mismatch check and for
    // what gets stored in boostedTabs — storing the raw, un-normalized `host`
    // (e.g. "www.example.com") made maybeClearBoostOnNavigation's normalized
    // comparison always mismatch on reload, instantly clearing the boost for
    // any www.-prefixed site.
    const claim = normalizeHost(host);

    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.url) {
        let tabHost = '';
        try { tabHost = normalizeHost(new URL(tab.url).hostname); } catch (e) {}
        if (tabHost && tabHost !== claim && !tabHost.endsWith('.' + claim)) {
          return { ok: false, reason: 'host_mismatch' };
        }
      }
    } catch (e) {
      // tab not found — fall through
    }

    // 1.1.3 — whitelist check lives INSIDE the lock so a concurrent
    // UPDATE_SETTINGS that adds `host` to the whitelist cannot complete
    // between our pre-check and the rule install. Boost rules use priority
    // 50; whitelist allow rules use priority 100 — installing both would
    // silently no-op the boost and lie to the popup.
    // M-9 — isSitePaused normalizes `www.` like every other site-rule lookup
    // (the old inline check missed `www.example.com` vs `example.com`). The
    // reply keeps its 1.x name ('whitelisted') for the popup.
    const settings = await getSettings();
    if (isSitePaused(host, settings)) {
      return { ok: false, reason: 'whitelisted' };
    }

    const prev = boostedTabs.get(tabId);
    let ids, evictedIds;
    if (prev && Array.isArray(prev.ruleIds) && prev.ruleIds.length === 3) {
      // Re-boosting an already-boosted tab: reuse its existing rule IDs
      // instead of allocating a new triplet. nextBoostRuleIds() treats the
      // tab's own slot as "in use" (it's still in boostedTabs), so calling it
      // here would always allocate fresh IDs and, once the 33-slot ring is
      // full, evict an unrelated tab's boost just to satisfy a re-boost that
      // didn't need a new slot at all.
      ids = prev.ruleIds;
      evictedIds = [];
    } else {
      ({ ids, evictedIds } = nextBoostRuleIds());
    }
    const [imgId, scriptId, mediaId] = ids;
    // Remove the previous boost for this tab (including the reused-IDs case —
    // updateSessionRules processes removals before adds, so folding the same
    // IDs into removeRuleIds is required even when re-adding them, matching
    // every other rule-install path in this file) + anything evicted from the ring.
    const removeRuleIds = [
      ...(prev ? prev.ruleIds : []),
      ...evictedIds
    ];
    const addRules = [
      buildThirdPartyBlockRule(imgId,    'image',  null, [tabId]),
      buildThirdPartyBlockRule(scriptId, 'script', null, [tabId]),
      buildThirdPartyBlockRule(mediaId,  'media',  null, [tabId]),
    ];

    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
      boostedTabs.set(tabId, { ruleIds: ids, host: claim, at: Date.now() });
      boostedTabsDirty = true;
      await persistBoostedTabs();
      try { await chrome.tabs.reload(tabId); } catch (e) {}
      return { ok: true };
    } catch (e) {
      console.warn('[Potatofy] boost install failed:', e);
      // nextBoostRuleIds() may have already evicted an unrelated tab's
      // bookkeeping entry before this DNR call was attempted. Persist that
      // change even on failure so the next SW restart's orphan-rule GC (see
      // rehydrateBoostedTabs) sees accurate in-memory state rather than a
      // stale pre-eviction snapshot.
      await persistBoostedTabs();
      return { ok: false, reason: 'install_failed' };
    }
  });
}

// PRECONDITION: caller holds withLock('dnr'). The teardown body without the lock,
// so the navigation path (which already holds the lock) can reuse it.
export async function clearBoostForTabLocked(tabId) {
  const info = boostedTabs.get(tabId);
  if (!info) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: info.ruleIds, addRules: [] });
  } catch (e) {
    // Rules are still active — keep the bookkeeping so the tab is still
    // reported as boosted and a future clear can retry, instead of dropping
    // tracking for rules that are actually still installed.
    console.warn('[Potatofy] failed to remove boost rules, keeping bookkeeping for retry:', tabId, e);
    return;
  }
  boostedTabs.delete(tabId);
  boostedTabsDirty = true;
  await persistBoostedTabs();
}

export async function clearBoostForTab(tabId) {
  // QA-04 — serialize under the same 'dnr' lock boostTab holds, so a clear that
  // arrives WHILE a boost is mid-install runs AFTER the install commits to
  // boostedTabs (instead of finding it empty, no-op'ing, and leaving rules
  // orphaned on a tab that has navigated away).
  // #13 — and wait for rehydrateBoostedTabs() first, like boostTab and
  // GET_BOOST_STATUS: right after a SW wake boostedTabs is still empty, so the
  // clear silently no-op'd and left the tab-scoped block rules installed.
  await _wakeReady;
  return withLock('dnr', () => clearBoostForTabLocked(tabId));
}

export async function maybeClearBoostOnNavigation(tabId, newUrl) {
  if (!newUrl) return;
  // Ignore non-http(s) schemes (about:blank flashes during SPA routing,
  // data:, chrome://, etc.). We deliberately leave the boost installed for those.
  if (!newUrl.startsWith('http://') && !newUrl.startsWith('https://')) return;
  let newHost;
  try {
    newHost = new URL(newUrl).hostname.replace(/^www\./, '').toLowerCase();
  } catch (e) { return; }
  // QA-04 — do the lookup + host comparison + teardown INSIDE the 'dnr' lock so a
  // boost still installing for this tab has committed to boostedTabs before we
  // read it. The old code read boostedTabs unlocked and returned early when the
  // install hadn't landed yet, leaving the boost active after navigation.
  await _wakeReady; // #13 — see clearBoostForTab
  await withLock('dnr', async () => {
    const info = boostedTabs.get(tabId);
    if (!info) return;
    if (newHost !== info.host && !newHost.endsWith('.' + info.host)) {
      await clearBoostForTabLocked(tabId);
    }
  });
}
