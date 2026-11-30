// Shared limits, alarm names, ruleset ids and dynamic-rule id ranges.


// Per-flush upper bound on stat increments. Guards against compromised content
// scripts or buggy reporters from corrupting lifetime counters with absurd
// values (e.g. Number.MAX_SAFE_INTEGER). Per-second pageload counts realistic
// only into the low thousands; 100k gives ~50x headroom.
export const MAX_INCREMENT = 100_000;

// Phase 2 — upper bound per calibration category. Legitimate resource sizes
// stay well below 100 MB; values above this indicate a spoofed message from
// a page script trying to inflate the bandwidth-saved display.
export const MAX_CALIBRATION_BYTES = 100_000_000;

// 1.1.3 — absolute counter ceiling. Even at MAX_INCREMENT per message and
// the per-tab rate limit below, a long-lived attack could still inflate a
// single counter past this without the ceiling. 1B is far above any plausible
// lifetime display value (Chrome traces top out around 10-100M for the heaviest
// counters), and stays well inside JS safe-integer range.
export const MAX_COUNTER_VALUE = 1_000_000_000;


export const BOOLEAN_SETTING_KEYS = [
  'blockingEnabled', 'tabSuspendEnabled', 'jsThrottleEnabled',
  'imageLazyEnabled', 'imageLowQualityEnabled', 'animationKillEnabled',
  'autoplayKillEnabled', 'prefetchStripEnabled', 'videoPauseEnabled',
  'videoPreloadNoneEnabled', 'thirdPartyScriptBlockEnabled',
  'foregroundPotatoEnabled', 'siteKillersEnabled', 'memoryPressureEnabled',
  'useCloudSync', 'syncHostsToCloud'
];

export const PRIVILEGED_MESSAGE_TYPES = new Set([
  // Writes
  'UPDATE_SETTINGS', 'BOOST_TAB', 'CLEAR_BOOST', 'DISCARD_NOW',
  'RESET_STATS', 'TOGGLE_POTATO_SITE', 'SET_SITE_RULE',
  // Reads that leak host lists, stats, or extension state. All legitimate callers
  // are popup / tests.js (sender.tab undefined) — the privileged check passes them
  // through and rejects any tab sender. Since SEC-01 (content script moved to the
  // ISOLATED world; MAIN-world page scripts can't reach chrome.runtime) this is
  // defense-in-depth rather than an actively-reachable surface, but it stays so the
  // guarantee holds even if a content-script bug or refactor ever forwards these.
  'GET_SETTINGS', 'GET_STATS', 'GET_BOOST_STATUS', 'GET_SITE_KILLERS', 'GET_TAB_STATS'
]);

export const MAX_PAUSED_SITES = 199; // one DNR allow rule each: base + 199 = 10199, last id inside [10000, 10200)
export const MAX_SITE_RULES = 400;   // total site rules (paused + overrides + JS/image blocks)
export const SETTINGS_SCHEMA_VERSION = 2; // 2.0: siteRules replaced whitelist + potatoSites

// ---------- Constants ----------

export const ALARM_IDLE         = 'potatofy-idle-check';
export const ALARM_PRESSURE     = 'potatofy-memory-pressure';
export const ALARM_STATS_FLUSH  = 'potatofy-stats-flush';
export const ALARM_TAB_PERSIST  = 'potatofy-tab-persist';
export const ALARM_DNR_POLL     = 'potatofy-dnr-poll';

export const STATIC_RULESET_ID = 'static-blocking-rules';
export const FONT_RULESET_ID   = 'font-blocking-rules';
// Always-on allow rules for sites' own asset CDNs (github.com → githubassets.com
// etc.) so the 3rd-party blocks don't break them. Never toggled by
// reconcileStaticRulesets and never counted as a block.
export const FIRST_PARTY_CDN_RULESET_ID = 'first-party-cdn-rules';
// Font-ruleset IDs from here up are icon-font ALLOW rules (Material Icons etc.),
// not blocks — classifyMatch must not count them as blockedFonts.
export const FONT_ALLOW_RULE_MIN_ID = 110;

// Dynamic rule ID partitioning. Each range is owned by exactly one sync
// function, which only removes IDs from its own range — so concurrent
// installs can't wipe each other.
// 2.0 — site rules use domain LISTS (one rule covers every paused site), so
// these are small fixed ids instead of one id per host. [10000, 10400) stays
// the managed allow range so a sync also removes 1.x per-host rules.
export const DYNAMIC_RULE_ALLOW_RANGE      = [10000, 10400];
export const DYNAMIC_RULE_PAUSED_TOP_ID    = 10000; // allow: every request in a tab whose top site is paused
export const DYNAMIC_RULE_PAUSED_INIT_ID   = 10001; // allow: requests a paused site's frames make anywhere
export const DYNAMIC_RULE_PAUSED_FRAME_ID  = 10002; // allowAllRequests: paused-site frames embedded elsewhere
export const DYNAMIC_RULE_TRACKER_EXEMPT_BASE = 10010; // 10010-10019 — allow: tracker lists off for some sites
export const DYNAMIC_RULE_3P_SCRIPT_BASE   = 20000; // 20000-20009 — 3rd-party script blocks
export const DYNAMIC_RULE_3P_IMAGE_BASE    = 20010; // 20010-20019 — 3rd-party image blocks (foreground potato)

// DNR priority ladder (highest wins; at equal priority allow beats block). An
// allow overrides EVERY lower-priority block whatever feature it belongs to,
// so per-feature exemptions sit just above that feature's own blocks:
//   100 paused-site allows        — everything off
//    60 first-party CDN allows    — rules/first-party-cdn.json (static)
//    50 3rd-party blocks + Boost  — per-site off/on via (excluded)TopDomains
//    20 tracker-list exemptions   — allow; per-site / global "blocking off"
//    11 surrogate redirects, icon-font allows — rules/*.json (static)
//    10 tracker + font blocks     — rules/static-rules.json, font-rules.json
export const PRIORITY = Object.freeze({
  paused: 100, cdnAllow: 60, thirdParty: 50, trackerExempt: 20, staticHigh: 11, staticBlock: 10,
});
// N-2 — BOOST_RULE_BASE MUST stay divisible by 3. classifyMatch() decodes the
// resource type from ruleId % 3 (0→image, 1→script, 2→media), and
// nextBoostRuleIds() allocates 3-ID groups on that assumption. Changing this to
// a non-multiple-of-3 base would silently misclassify every boost match.
export const BOOST_RULE_BASE             = 30000; // 30000-30099 — tab-scoped ephemeral boost rules

export const PRESSURE_MIN_AGE_MS = 30 * 1000;
export const DNR_POLL_WINDOW_MS  = 5 * 60 * 1000; // getMatchedRules() in production looks back 5 min
