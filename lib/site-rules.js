// Per-site rules (settings v2). Shared by the service worker, popup and options.
//
// settings.siteRules = {
//   'example.com': {
//     paused?: true,                 // every Potatofy feature off on this site
//     overrides?: { featureKey: bool }, // force one feature on/off here
//     jsBlocked?: true,              // contentSettings: block JavaScript (was potatoSites.js)
//     imagesBlocked?: true,          // contentSettings: block images     (was potatoSites.img)
//   }
// }
//
// A rule for a domain also covers its subdomains (like the old whitelist). When
// several rules match a host, `paused` applies if ANY matching rule is paused,
// and each override comes from the MOST specific rule that sets it.

import { normalizeHost } from './formatters.js';

// Features a site rule may override. Global-only settings (memory pressure,
// thresholds, cloud sync) are deliberately absent.
export const SITE_OVERRIDE_KEYS = [
  // Content features (applied by the content script)
  'jsThrottleEnabled', 'imageLazyEnabled', 'imageLowQualityEnabled',
  'animationKillEnabled', 'autoplayKillEnabled', 'prefetchStripEnabled',
  'videoPauseEnabled', 'videoPreloadNoneEnabled', 'siteKillersEnabled',
  // Network features (DNR)
  'blockingEnabled', 'thirdPartyScriptBlockEnabled', 'foregroundPotatoEnabled',
  // Tab management
  'tabSuspendEnabled',
];

// Rule hosts that cover `host`, least specific first.
export function matchingRuleHosts(host, siteRules) {
  const h = normalizeHost(host);
  if (!h || !siteRules) return [];
  const out = [];
  const labels = h.split('.');
  for (let i = labels.length - 1; i >= 0; i--) {
    const candidate = labels.slice(i).join('.');
    if (Object.prototype.hasOwnProperty.call(siteRules, candidate)) out.push(candidate);
  }
  return out;
}

// The effective rule for one host: { paused, overrides, jsBlocked, imagesBlocked, hosts }.
export function effectiveSiteRule(host, siteRules) {
  const hosts = matchingRuleHosts(host, siteRules);
  const eff = { paused: false, overrides: {}, jsBlocked: false, imagesBlocked: false, hosts };
  for (const rh of hosts) {
    const r = siteRules[rh];
    if (r.paused) eff.paused = true;
    if (r.jsBlocked) eff.jsBlocked = true;
    if (r.imagesBlocked) eff.imagesBlocked = true;
    if (r.overrides) Object.assign(eff.overrides, r.overrides); // later = more specific wins
  }
  return eff;
}

export function isSitePaused(host, settings) {
  return effectiveSiteRule(host, settings && settings.siteRules).paused;
}

// Resolves every overridable feature for a frame. `topHost` is the tab's
// top-level host (pass the same host for a top frame). A frame is fully off
// when either its own site or the page embedding it is paused; otherwise the
// top page's overrides win over the frame's own, which win over global.
export function resolveFeatures(frameHost, topHost, settings) {
  const rules = settings && settings.siteRules;
  const top = effectiveSiteRule(topHost || frameHost, rules);
  const own = topHost && normalizeHost(topHost) !== normalizeHost(frameHost)
    ? effectiveSiteRule(frameHost, rules)
    : top;
  const out = {};
  const paused = top.paused || own.paused;
  for (const k of SITE_OVERRIDE_KEYS) {
    if (paused) { out[k] = false; continue; }
    const v = k in top.overrides ? top.overrides[k] : k in own.overrides ? own.overrides[k] : settings[k];
    out[k] = !!v;
  }
  return out;
}

// Hosts with a paused rule (exact rule keys, not expanded).
export function pausedHosts(settings) {
  const rules = (settings && settings.siteRules) || {};
  return Object.keys(rules).filter(h => rules[h] && rules[h].paused);
}

// True when the rule carries no information and can be deleted.
export function isEmptySiteRule(rule) {
  if (!rule) return true;
  return !rule.paused && !rule.jsBlocked && !rule.imagesBlocked &&
    !(rule.overrides && Object.keys(rule.overrides).length > 0);
}
