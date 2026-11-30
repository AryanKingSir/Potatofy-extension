// declarativeNetRequest rules, contentSettings sync and match polling.

import { normalizeHost } from '../lib/formatters.js';
import { isSitePaused, pausedHosts, isEmptySiteRule } from '../lib/site-rules.js';
import { MAX_PAUSED_SITES, MAX_SITE_RULES, STATIC_RULESET_ID, FONT_RULESET_ID, FIRST_PARTY_CDN_RULESET_ID, FONT_ALLOW_RULE_MIN_ID, DYNAMIC_RULE_ALLOW_RANGE, DYNAMIC_RULE_PAUSED_TOP_ID, DYNAMIC_RULE_PAUSED_INIT_ID, DYNAMIC_RULE_PAUSED_FRAME_ID, DYNAMIC_RULE_TRACKER_EXEMPT_BASE, DYNAMIC_RULE_3P_SCRIPT_BASE, DYNAMIC_RULE_3P_IMAGE_BASE, PRIORITY, BOOST_RULE_BASE, DNR_POLL_WINDOW_MS } from './constants.js';
import { isValidInitiatorDomain, isDnrInitiatorDomain } from './hosts.js';
import { getSettings, saveSettingsLocked, validateSettings } from './settings.js';
import { withLock, _wakeReady } from './state.js';
import { bufferIncrement } from './stats.js';
import { addTabStats } from './tab-stats.js';

const ALL_RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'
];

// Boost's tab-scoped blocks (see sw/boost.js). Same priority as the global
// 3rd-party blocks, below the first-party CDN allows.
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
    priority: PRIORITY.thirdParty,
    action: { type: 'block' },
    condition
  };
}

// Nearest proper ancestor of `host` among `hosts` (a.b.c → b.c → c), or null.
function nearestAncestor(host, hostSet) {
  const labels = host.split('.');
  for (let i = 1; i < labels.length; i++) {
    const cand = labels.slice(i).join('.');
    if (hostSet.has(cand)) return cand;
  }
  return null;
}

// Where a boolean feature resolves to true, as a list of DNR condition
// fragments over the TOP-LEVEL site ({ topDomains?, excludedTopDomains? }).
// `overrides` maps host → true/false for sites that override `globalOn`; as in
// lib/site-rules.js, the most specific host decides. DNR's excluded domains
// always beat included ones (whatever their specificity), so a site switched
// back on inside a switched-off parent can't share a rule with that parent:
// each nesting level gets its own fragment. Returns [] when the feature is off
// everywhere.
export function featureRegion(globalOn, overrides) {
  const hosts = new Set(overrides.keys());
  const parentValue = (h) => {
    const p = nearestAncestor(h, hosts);
    return p ? overrides.get(p) : globalOn;
  };
  // A "start" turns the feature on below a part of the tree where it was off;
  // a "stop" turns it off below a part where it was on. The root starts when
  // globalOn.
  const starts = [...hosts].filter(h => overrides.get(h) && !parentValue(h));
  const stops = [...hosts].filter(h => !overrides.get(h) && parentValue(h));
  const startSet = new Set(starts);
  const nearestStart = (h) => nearestAncestor(h, startSet); // null = the root
  const level = (h) => { let n = 0; for (let a = nearestStart(h); a; a = nearestStart(a)) n++; return n; };

  const fragments = [];
  if (globalOn) {
    const excl = stops.filter(h => nearestStart(h) === null).sort();
    fragments.push(excl.length ? { excludedTopDomains: excl } : {});
  }
  const byLevel = new Map();
  for (const h of starts) {
    const lv = level(h);
    if (!byLevel.has(lv)) byLevel.set(lv, []);
    byLevel.get(lv).push(h);
  }
  for (const lv of [...byLevel.keys()].sort((a, b) => a - b)) {
    const group = byLevel.get(lv).sort();
    const groupSet = new Set(group);
    const excl = stops.filter(h => groupSet.has(nearestStart(h))).sort();
    fragments.push(excl.length ? { topDomains: group, excludedTopDomains: excl } : { topDomains: group });
  }
  return fragments;
}

// host → bool for every site rule overriding `key` (DNR-matchable hosts only).
function overridesFor(settings, key) {
  const map = new Map();
  for (const [host, rule] of Object.entries(settings.siteRules || {})) {
    const v = rule.overrides && rule.overrides[key];
    if (typeof v === 'boolean' && isDnrInitiatorDomain(host)) map.set(host, v);
  }
  return map;
}

// Each feature has a 10-id block; one rule per nesting level of site rules
// (parent off → child on → grandchild off …), so 10 is far beyond real use.
const MAX_REGION_RULES = 10;

// Every dynamic rule syncDynamicRulesLocked owns, built from the settings
// alone (pure — unit-tested directly). See PRIORITY in constants.js.
export function buildManagedRules(settings) {
  const rules = [];
  const paused = pausedHosts(settings).filter(isDnrInitiatorDomain).slice(0, MAX_PAUSED_SITES).sort();
  if (paused.length) {
    // topDomains covers every request in a tab showing a paused site — its
    // cross-origin iframes included — immediately, without a reload.
    rules.push({ id: DYNAMIC_RULE_PAUSED_TOP_ID, priority: PRIORITY.paused, action: { type: 'allow' },
      condition: { topDomains: paused, resourceTypes: ALL_RESOURCE_TYPES } });
    // A paused site embedded elsewhere (video player, payment frame): requests
    // its frames make, right away …
    rules.push({ id: DYNAMIC_RULE_PAUSED_INIT_ID, priority: PRIORITY.paused, action: { type: 'allow' },
      condition: { initiatorDomains: paused, resourceTypes: ALL_RESOURCE_TYPES } });
    // … and its whole frame tree from the next load.
    rules.push({ id: DYNAMIC_RULE_PAUSED_FRAME_ID, priority: PRIORITY.paused, action: { type: 'allowAllRequests' },
      condition: { requestDomains: paused, resourceTypes: ['main_frame', 'sub_frame'] } });
  }

  // Tracker lists (static rulesets) can't be edited per site, so "blocking
  // off" for a site is an allow just above them, over the region where
  // blockingEnabled resolves FALSE. (When it's off everywhere, the rulesets
  // are simply disabled — see reconcileStaticRulesets.)
  const blocking = overridesFor(settings, 'blockingEnabled');
  if (staticRulesetsNeeded(settings)) {
    const inverted = new Map([...blocking].map(([h, v]) => [h, !v]));
    featureRegion(!settings.blockingEnabled, inverted).slice(0, MAX_REGION_RULES).forEach((frag, i) => {
      rules.push({ id: DYNAMIC_RULE_TRACKER_EXEMPT_BASE + i, priority: PRIORITY.trackerExempt,
        action: { type: 'allow' }, condition: { ...frag, resourceTypes: ALL_RESOURCE_TYPES } });
    });
  }

  // QUALITY-07 — the 3rd-party blocks never list paused sites: the priority-100
  // allows above already win there.
  const thirdParty = [
    ['thirdPartyScriptBlockEnabled', 'script', DYNAMIC_RULE_3P_SCRIPT_BASE],
    ['foregroundPotatoEnabled', 'image', DYNAMIC_RULE_3P_IMAGE_BASE],
  ];
  for (const [key, type, base] of thirdParty) {
    featureRegion(!!settings[key], overridesFor(settings, key)).slice(0, MAX_REGION_RULES).forEach((frag, i) => {
      rules.push({ id: base + i, priority: PRIORITY.thirdParty, action: { type: 'block' },
        condition: { ...frag, resourceTypes: [type], domainType: 'thirdParty' } });
    });
  }
  return rules;
}

// The tracker/font rulesets are needed wherever blocking resolves on.
export function staticRulesetsNeeded(settings) {
  return !!settings.blockingEnabled || [...overridesFor(settings, 'blockingEnabled').values()].some(Boolean);
}

export function inManagedRange(id) {
  // syncDynamicRulesLocked owns the site-rule allows and the global 3rd-party
  // blocks. Boost rules (30000-30099) are NOT managed here — they're tab-scoped
  // and cleaned by separate handlers, so a settings change must not wipe them.
  return (id >= DYNAMIC_RULE_ALLOW_RANGE[0] && id < DYNAMIC_RULE_ALLOW_RANGE[1]) ||
         (id >= DYNAMIC_RULE_3P_SCRIPT_BASE && id < DYNAMIC_RULE_3P_IMAGE_BASE + 10);
}

// ---------- DNR sync (site rules + global 3rd-party blocks) ----------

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

    const addRules = buildManagedRules(settings);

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
  // On when blocking applies anywhere — globally, or on a site that forces it
  // on (the tracker-exemption allows then cover everywhere else).
  const on = staticRulesetsNeeded(settings);
  (on ? enableIds : disableIds).push(STATIC_RULESET_ID);
  (on ? enableIds : disableIds).push(FONT_RULESET_ID);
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

// ---------- contentSettings (per-site JS / image blocking — NOT used by Boost) ----------

export async function syncContentSettings() {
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
  const jobs = [];
  for (const [host, rule] of Object.entries(settings.siteRules || {})) {
    if (!rule.jsBlocked && !rule.imagesBlocked) continue;
    if (!isValidInitiatorDomain(host)) continue;
    // A paused site is exempt from these blocks too — otherwise pausing a site
    // with a leftover JS/image block keeps it blocked despite the user
    // explicitly opting it out.
    if (isSitePaused(host, settings)) continue;
    // IP hosts have no subdomains, and a `*.` wildcard on an IP isn't a valid
    // content-settings pattern — emitting it made every sync report failure.
    const isIp = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
    const patterns = isIp ? [`*://${host}/*`] : [`*://*.${host}/*`, `*://${host}/*`];
    for (const primaryPattern of patterns) {
      if (rule.jsBlocked) {
        jobs.push(chrome.contentSettings.javascript.set({ primaryPattern, setting: 'block' }));
      }
      if (rule.imagesBlocked) {
        jobs.push(chrome.contentSettings.images.set({ primaryPattern, setting: 'block' }));
      }
    }
  }
  const results = await Promise.allSettled(jobs);
  return !results.some(r => r.status === 'rejected');
}

// Read-modify-write of one site rule. `mutate(rule)` edits a copy of the
// host's current rule (or {}); returning false aborts. The result goes through
// validateSettings (shape + caps) before saving, then the DNR allow rules and
// contentSettings are re-synced. Returns false for an invalid host, an aborted
// edit, or a new host past MAX_SITE_RULES.
export async function updateSiteRule(host, mutate) {
  if (!isValidInitiatorDomain(host)) return false;
  const cleanHost = normalizeHost(host);
  // QA-02 — read + modify + write atomically under the settings lock so a
  // concurrent UPDATE_SETTINGS can't clobber this per-site change (or vice-versa).
  // saveSettingsLocked (not saveSettings) avoids re-entering the held lock.
  const saved = await withLock('settings', async () => {
    const settings = await getSettings();
    const rules = settings.siteRules || {};
    const existed = Object.prototype.hasOwnProperty.call(rules, cleanHost);
    const rule = structuredClone(rules[cleanHost] || {});
    if (mutate(rule) === false) return null;
    if (isEmptySiteRule(rule)) {
      delete rules[cleanHost];
    } else {
      if (!existed && Object.keys(rules).length >= MAX_SITE_RULES) return null;
      rules[cleanHost] = rule;
    }
    const validated = validateSettings({ ...settings, siteRules: rules });
    await saveSettingsLocked(validated);
    return validated;
  });
  if (!saved) return false;

  // QA-05 — reconcile under the same 'dnr' lock the other sync paths
  // (bootstrap, UPDATE_SETTINGS) use, so a clear can't interleave with a
  // concurrent reconcile.
  await withLock('dnr', async () => {
    await syncDynamicRulesLocked(saved);
    await syncContentSettings();
  });
  return true;
}

// 1.x "Kill JS / Kill images here" — kept as its own message for the popup.
export async function setPotatoSite(host, opts) {
  return updateSiteRule(host, (rule) => {
    if (opts.js !== undefined) { if (opts.js) rule.jsBlocked = true; else delete rule.jsBlocked; }
    if (opts.img !== undefined) { if (opts.img) rule.imagesBlocked = true; else delete rule.imagesBlocked; }
  });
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
  if (rule.ruleId >= DYNAMIC_RULE_3P_SCRIPT_BASE && rule.ruleId < DYNAMIC_RULE_3P_IMAGE_BASE) return 'thirdPartyScriptsBlocked';
  if (rule.ruleId >= DYNAMIC_RULE_3P_IMAGE_BASE && rule.ruleId < DYNAMIC_RULE_3P_IMAGE_BASE + 10) return 'thirdPartyImagesBlocked';
  if (rule.ruleId >= BOOST_RULE_BASE && rule.ruleId < BOOST_RULE_BASE + 100) {
    const offset = rule.ruleId % 3;
    if (offset === 1) return 'thirdPartyScriptsBlocked';
    if (offset === 2) return 'mediaBlocked';    // media — own bucket, not the
                                                 // generic tracker/ad counter
    return 'thirdPartyImagesBlocked';           // offset === 0
  }
  if (rule.ruleId >= DYNAMIC_RULE_ALLOW_RANGE[0] && rule.ruleId < DYNAMIC_RULE_ALLOW_RANGE[1]) return null;
  if (rule.rulesetId === FIRST_PARTY_CDN_RULESET_ID) return null;
  if (rule.rulesetId === FONT_RULESET_ID) {
    return rule.ruleId >= FONT_ALLOW_RULE_MIN_ID ? null : 'blockedFonts';
  }
  return 'blockedRequests';
}

// getMatchedRules is limited to 20 calls per 10 minutes. The once-a-minute
// alarm uses 10; the popup may add one refresh a minute on top (below).
const POPUP_POLL_MIN_INTERVAL_MS = 60 * 1000;

// Serialized: two overlapping polls would read the same cursor and count the
// same matches twice.
export async function pollDNRMatches() {
  return withLock('dnr-poll', pollDNRMatchesLocked);
}

// Polls only if no poll ran in the last minute (persisted, so a worker
// restart doesn't reset the budget). Used when the popup opens.
export async function pollDNRMatchesIfStale() {
  return withLock('dnr-poll', async () => {
    const { dnrPollAt } = await chrome.storage.session.get('dnrPollAt');
    if (Date.now() - (Number(dnrPollAt) || 0) < POPUP_POLL_MIN_INTERVAL_MS) return;
    await pollDNRMatchesLocked();
  });
}

async function pollDNRMatchesLocked() {
  await _wakeReady;
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.getMatchedRules) return;
  let queryStartTs = Date.now();
  try { await chrome.storage.session.set({ dnrPollAt: queryStartTs }); } catch (e) {}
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
    const perTab = new Map(); // tabId -> [{ key, at }]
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
      if (Number.isInteger(m.tabId) && m.tabId >= 0) {
        if (!perTab.has(m.tabId)) perTab.set(m.tabId, []);
        perTab.get(m.tabId).push({ key, at: m.timeStamp });
      }
    }
    if (Object.keys(patch).length > 0) {
      await bufferIncrement(patch);
    }
    // Per-match timestamps let addTabStats drop matches from a page the tab
    // has since navigated away from.
    for (const [tabId, list] of perTab) {
      for (const { key, at } of list) addTabStats(tabId, { [key]: 1 }, at);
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
