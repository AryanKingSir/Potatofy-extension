// declarativeNetRequest rules, contentSettings sync and match polling.

import { normalizeHost } from '../lib/formatters.js';
import { MAX_WHITELIST, MAX_POTATO_SITES, STATIC_RULESET_ID, FONT_RULESET_ID, FIRST_PARTY_CDN_RULESET_ID, FONT_ALLOW_RULE_MIN_ID, DYNAMIC_RULE_WHITELIST_BASE, DYNAMIC_RULE_WHITELIST_FRAME_BASE, DYNAMIC_RULE_3P_SCRIPT_ID, DYNAMIC_RULE_3P_IMAGE_ID, BOOST_RULE_BASE, DNR_POLL_WINDOW_MS } from './constants.js';
import { isHostWhitelisted, isValidInitiatorDomain, isDnrInitiatorDomain } from './hosts.js';
import { getSettings, saveSettingsLocked } from './settings.js';
import { withLock, _wakeReady } from './state.js';
import { bufferIncrement } from './stats.js';

export function buildWhitelistRule(hostname, id) {
  return {
    id,
    priority: 100,
    action: { type: 'allow' },
    condition: {
      initiatorDomains: [hostname],
      resourceTypes: [
        'main_frame', 'sub_frame', 'stylesheet', 'script', 'image',
        'font', 'object', 'xmlhttprequest', 'ping', 'csp_report',
        'media', 'websocket', 'other'
      ]
    }
  };
}

// The initiator-scoped allow rule above only covers requests the whitelisted
// site itself makes. Requests from inside a cross-origin iframe it embeds
// (payment widget, video player) have the IFRAME as their initiator, so 3rd-party
// blocking still hit them. allowAllRequests on the site's own document load
// exempts every request in that frame tree. It only applies from the next
// navigation, which is why the initiator rule is kept for immediate effect.
export function buildWhitelistFrameRule(hostname, id) {
  return {
    id,
    priority: 100,
    action: { type: 'allowAllRequests' },
    condition: {
      requestDomains: [hostname],
      resourceTypes: ['main_frame', 'sub_frame']
    }
  };
}

export function buildThirdPartyBlockRule(id, resourceType, excludedInitiatorDomains, tabIds) {
  const condition = {
    resourceTypes: [resourceType],
    domainType: 'thirdParty'
  };
  if (excludedInitiatorDomains && excludedInitiatorDomains.length > 0) {
    condition.excludedInitiatorDomains = excludedInitiatorDomains;
  }
  if (Array.isArray(tabIds) && tabIds.length > 0) {
    condition.tabIds = tabIds;
  }
  return {
    id,
    priority: 50,
    action: { type: 'block' },
    condition
  };
}

export function inManagedRange(id) {
  // syncDynamicRulesLocked owns whitelist + global 3p block ranges.
  // Boost rules (30000-30099) are NOT managed here — they're tab-scoped and
  // cleaned by separate handlers, so a settings change must not wipe them.
  return (id >= DYNAMIC_RULE_WHITELIST_BASE && id < DYNAMIC_RULE_WHITELIST_BASE + 200) ||
         (id >= DYNAMIC_RULE_WHITELIST_FRAME_BASE && id < DYNAMIC_RULE_WHITELIST_FRAME_BASE + 200) ||
         id === DYNAMIC_RULE_3P_SCRIPT_ID ||
         id === DYNAMIC_RULE_3P_IMAGE_ID;
}

// ---------- DNR sync (whitelist + global 3rd-party blocks) ----------

// PRECONDITION: caller must hold withLock('dnr'). Both call sites (bootstrap,
// UPDATE_SETTINGS) run reconcileStaticRulesets + this + syncPotatoSites under
// ONE lock acquisition (H-5) instead of releasing and re-acquiring between them.
// `settings` is passed in by the caller (which already fetched it for
// reconcileStaticRulesets) rather than re-fetched here, so a concurrent
// UPDATE_SETTINGS write between two internal getSettings() calls can't leave
// this function and its caller operating on different settings snapshots
// within the same lock.
export async function syncDynamicRulesLocked(settings) {
  let ok = true;
  {
    const existing = await chrome.declarativeNetRequest.getDynamicRules();
    // Only touch IDs we own. Boost rules (30000+) are managed separately and
    // must survive a settings update.
    const removeRuleIds = Array.from(new Set(existing.filter(r => inManagedRange(r.id)).map(r => r.id)));

    // Hard cap at MAX_WHITELIST so we never emit IDs outside [10000, 10200) /
    // [10200, 10400) (the initiator-allow and allowAllRequests ranges).
    // Anything past the cap would orphan rules — inManagedRange wouldn't pick
    // them up on the next sync and they'd accumulate until the 5000-rule
    // dynamic budget is exhausted.
    // QA-14 — emit DNR allow-rules only for DNR-matchable hosts (skips bare IPs).
    const valid = (settings.whitelist || [])
      .filter(isDnrInitiatorDomain)
      .slice(0, MAX_WHITELIST);
    const addRules = valid.map((h, i) => buildWhitelistRule(h, DYNAMIC_RULE_WHITELIST_BASE + i));
    valid.forEach((h, i) => addRules.push(buildWhitelistFrameRule(h, DYNAMIC_RULE_WHITELIST_FRAME_BASE + i)));

    // QUALITY-07 — do NOT pass excludedInitiatorDomains. The priority-100 whitelist
    // allow-rules above already override these priority-50 block rules for
    // whitelisted hosts, so the exclusion list was redundant — and dropping it
    // sidesteps Chrome's per-condition domain-count limit when the whitelist is large
    // (the old code silently lost 3rd-party blocking once the whitelist exceeded it).
    if (settings.thirdPartyScriptBlockEnabled) {
      addRules.push(buildThirdPartyBlockRule(DYNAMIC_RULE_3P_SCRIPT_ID, 'script', null));
    }
    if (settings.foregroundPotatoEnabled) {
      addRules.push(buildThirdPartyBlockRule(DYNAMIC_RULE_3P_IMAGE_ID, 'image', null));
    }

    try {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
      return true;
    } catch (e) {
      console.warn('[Potatofy] bulk dynamic-rules update failed, retrying per-rule:', e);
    }
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules: [] });
    } catch (e) {
      // Bulk removal also failed — fall back to removing each ID individually
      // so a still-present old rule can't collide with the adds below and
      // lock sync up until the next SW restart.
      for (const id of removeRuleIds) {
        try { await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [id], addRules: [] }); }
        catch (e2) { console.warn('[Potatofy] failed to remove stale rule:', id, e2); ok = false; }
      }
    }
    for (const rule of addRules) {
      try {
        await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [rule] });
      } catch (e) {
        // Rule ID still present (removal above didn't fully land) — retry
        // once with an explicit remove-then-add instead of giving up.
        try {
          await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [rule.id], addRules: [rule] });
        } catch (e2) {
          console.warn('[Potatofy] skipping invalid rule:', rule.id, e2);
          ok = false;
        }
      }
    }
  }
  return ok;
}

// ---------- Static rulesets ----------
// PRECONDITION: caller must hold withLock('dnr'). Both call sites (bootstrap,
// UPDATE_SETTINGS) wrap this; nothing else should call it directly.

export async function reconcileStaticRulesets(settings) {
  const enableIds = [];
  const disableIds = [];
  (settings.blockingEnabled ? enableIds : disableIds).push(STATIC_RULESET_ID);
  (settings.blockingEnabled ? enableIds : disableIds).push(FONT_RULESET_ID);
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: enableIds,
      disableRulesetIds: disableIds
    });
    return true;
  } catch (e) {
    console.warn('[Potatofy] reconcileStaticRulesets failed:', e);
    return false;
  }
}

// ---------- contentSettings (per-site Potato Mode — R4 only, NOT used by Boost) ----------

export async function syncPotatoSites() {
  if (!chrome.contentSettings) return true;
  // QA-05 — reconcile from scratch: clear ALL of the extension's own
  // contentSettings overrides, then write ONLY active 'block' rules. The old code
  // wrote 'allow' for non-blocked sites, which overrode the user's own global
  // default (e.g. globally-blocked JS got force-allowed) and left a permanent
  // per-site record cluttering the profile. Clearing first + only emitting blocks
  // means a removed/disabled site reverts to the user's default.
  try { await chrome.contentSettings.javascript.clear({}); } catch (e) {}
  try { await chrome.contentSettings.images.clear({}); } catch (e) {}
  const settings = await getSettings();
  const whitelist = settings.whitelist || [];
  const sites = settings.potatoSites || {};
  const jobs = [];
  for (const [host, opts] of Object.entries(sites)) {
    if (!isValidInitiatorDomain(host)) continue;
    // Whitelisting a site must exempt it from potato-mode blocks too —
    // otherwise a whitelisted domain with a leftover potatoSites entry stays
    // blocked despite the user explicitly opting it out.
    if (isHostWhitelisted(host, whitelist)) continue;
    // IP hosts have no subdomains, and a `*.` wildcard on an IP isn't a valid
    // content-settings pattern — emitting it made every sync report failure.
    const isIp = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
    const patterns = isIp ? [`*://${host}/*`] : [`*://*.${host}/*`, `*://${host}/*`];
    for (const primaryPattern of patterns) {
      if (opts.js) {
        jobs.push(chrome.contentSettings.javascript.set({ primaryPattern, setting: 'block' }));
      }
      if (opts.img) {
        jobs.push(chrome.contentSettings.images.set({ primaryPattern, setting: 'block' }));
      }
    }
  }
  const results = await Promise.allSettled(jobs);
  return !results.some(r => r.status === 'rejected');
}

export async function setPotatoSite(host, opts) {
  if (!isValidInitiatorDomain(host)) return false;
  const cleanHost = normalizeHost(host);
  // QA-02 — read + modify + write atomically under the settings lock so a
  // concurrent UPDATE_SETTINGS can't clobber this per-site change (or vice-versa).
  // saveSettingsLocked (not saveSettings) avoids re-entering the held lock.
  const applied = await withLock('settings', async () => {
    const settings = await getSettings();
    const sites = { ...(settings.potatoSites || {}) };
    const current = sites[cleanHost] || { js: false, img: false };
    const next = {
      js:  opts.js  !== undefined ? !!opts.js  : current.js,
      img: opts.img !== undefined ? !!opts.img : current.img
    };
    // BUG-2 — enforce the MAX_POTATO_SITES cap on this path too (previously
    // only validateSettings() checked it); only blocks adding a genuinely
    // new host, never an edit to one already present.
    if (!(cleanHost in sites) && Object.keys(sites).length >= MAX_POTATO_SITES) return false;
    if (!next.js && !next.img) delete sites[cleanHost];
    else sites[cleanHost] = next;
    settings.potatoSites = sites;
    await saveSettingsLocked(settings);
    return true;
  });

  if (!applied) return false;

  // QA-05 — reconcile contentSettings (clear-all + re-apply only active blocks)
  // under the same 'dnr' lock the other sync paths (bootstrap, UPDATE_SETTINGS)
  // use, so the clear can't interleave with a concurrent reconcile.
  if (chrome.contentSettings) {
    await withLock('dnr', () => syncPotatoSites());
  }
  return true;
}


// ---------- DNR feedback (production-safe via polling) ----------
// `getMatchedRules` works in both packaged and unpacked builds when
// `declarativeNetRequestFeedback` is granted, but only returns matches from the
// last ~5 minutes in production. We poll once a minute and dedupe by timestamp.
// (The unpacked-only `onRuleMatchedDebug` listener was removed: it counted the
// same matches this poll counts, doubling every DNR stat in dev builds.)
//
// The `declarativeNetRequestFeedback` permission in manifest.json exists for
// this polling path. In production, getMatchedRules returns only rule IDs and
// timestamps (NOT full URLs); the polled metadata stays inside the SW.

export function classifyMatch(rule) {
  if (!rule) return null;
  if (rule.ruleId === DYNAMIC_RULE_3P_SCRIPT_ID) return 'thirdPartyScriptsBlocked';
  if (rule.ruleId === DYNAMIC_RULE_3P_IMAGE_ID)  return 'thirdPartyImagesBlocked';
  if (rule.ruleId >= BOOST_RULE_BASE && rule.ruleId < BOOST_RULE_BASE + 100) {
    const offset = rule.ruleId % 3;
    if (offset === 1) return 'thirdPartyScriptsBlocked';
    if (offset === 2) return 'mediaBlocked';    // media — own bucket, not the
                                                 // generic tracker/ad counter
    return 'thirdPartyImagesBlocked';           // offset === 0
  }
  if (rule.ruleId >= DYNAMIC_RULE_WHITELIST_BASE && rule.ruleId < DYNAMIC_RULE_3P_SCRIPT_ID) return null;
  if (rule.rulesetId === FIRST_PARTY_CDN_RULESET_ID) return null;
  if (rule.rulesetId === FONT_RULESET_ID) {
    return rule.ruleId >= FONT_ALLOW_RULE_MIN_ID ? null : 'blockedFonts';
  }
  return 'blockedRequests';
}

export async function pollDNRMatches() {
  await _wakeReady;
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.getMatchedRules) return;
  let queryStartTs = Date.now();
  try {
    const session = await chrome.storage.session.get('dnrLastPollTs');
    const lastTs = Number(session.dnrLastPollTs) || (Date.now() - DNR_POLL_WINDOW_MS);
    queryStartTs = Date.now();
    const filter = { minTimeStamp: lastTs };
    const result = await chrome.declarativeNetRequest.getMatchedRules(filter);
    const matches = (result && result.rulesMatchedInfo) || [];
    if (matches.length === 0) {
      // Advance to the timestamp captured BEFORE the query started, not
      // Date.now() evaluated after it resolves — otherwise a match landing
      // during the query's own in-flight window is silently skipped.
      await chrome.storage.session.set({ dnrLastPollTs: queryStartTs });
      return;
    }
    const patch = Object.create(null);
    let newestTs = lastTs;
    for (const m of matches) {
      // Advance newestTs for EVERY match, including unclassified ones (e.g.
      // whitelist rules), BEFORE the classify/continue below. Previously an
      // unclassified match as the newest in a batch never advanced newestTs,
      // so the poll window stalled and the same match was re-fetched every
      // minute for up to the full 5-minute retention window.
      if (m.timeStamp > newestTs) newestTs = m.timeStamp;
      const key = classifyMatch(m.rule);
      if (!key) continue;
      patch[key] = (patch[key] || 0) + 1;
    }
    if (Object.keys(patch).length > 0) {
      await bufferIncrement(patch);
    }
    // Advance past the newest seen, plus 1ms to avoid re-counting the same.
    await chrome.storage.session.set({ dnrLastPollTs: newestTs + 1 });
  } catch (e) {
    // getMatchedRules throws if quota is exceeded. Advance past this window
    // instead of leaving dnrLastPollTs stuck — otherwise the next successful
    // poll replays the whole un-advanced backlog and double-counts matches
    // already counted in a previous cycle.
    try { await chrome.storage.session.set({ dnrLastPollTs: queryStartTs }); } catch (e2) {}
  }
}
