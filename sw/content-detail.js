// Builds the per-frame feature flags sent to content scripts.

import { normalizeHost } from '../lib/formatters.js';
import { isHostWhitelisted } from './hosts.js';
import { getSettings } from './settings.js';
import { getSiteKillers } from './site-killers.js';

export function killersForHost(hostname, killerMap) {
  if (!killerMap) return [];
  const host = normalizeHost(hostname);
  // BUG-2 — pick only the single most-specific (longest) matching pattern instead
  // of concatenating every ancestor match, so e.g. m.youtube.com no longer also
  // inherits youtube.com's (desktop) selectors, and old.reddit.com no longer
  // inherits reddit.com's.
  let bestLen = -1;
  let bestSelectors = null;
  for (const [pattern, selectors] of Object.entries(killerMap)) {
    const p = normalizeHost(pattern);
    if ((host === p || host.endsWith('.' + p)) && p.length > bestLen) {
      bestLen = p.length;
      bestSelectors = selectors;
    }
  }
  return Array.isArray(bestSelectors) ? bestSelectors.slice() : [];
}

// 1.1.3 — synchronous detail builder. Used by both buildContentDetail (which
// fetches settings + killerMap from storage) and broadcastSettingsUpdate
// (which fetches them ONCE outside the loop). Avoids N×storage I/O per
// settings change.
// QUALITY-05 — one list of the boolean feature flags sent to the content script,
// so adding a content toggle is a single-line change here (kept in sync with the
// content script's `settings` object).
export const CONTENT_DETAIL_BOOL_KEYS = [
  'jsThrottleEnabled', 'imageLazyEnabled', 'imageLowQualityEnabled',
  'animationKillEnabled', 'autoplayKillEnabled', 'prefetchStripEnabled',
  'videoPauseEnabled', 'videoPreloadNoneEnabled', 'siteKillersEnabled'
];

// `topHostname` is the tab's top-level host. A frame is treated as whitelisted
// when EITHER its own host or the page embedding it is whitelisted — otherwise an
// embedded player/payment iframe (or an about:blank ad frame, whose host is '')
// on a whitelisted site still got every content feature applied.
export function buildContentDetailFromCache(hostname, settings, killerMap, topHostname) {
  const whitelisted = isHostWhitelisted(hostname, settings.whitelist) ||
    (!!topHostname && isHostWhitelisted(topHostname, settings.whitelist));
  const siteKillers = (settings.siteKillersEnabled && !whitelisted)
    ? killersForHost(hostname, killerMap)
    : [];
  const detail = { siteKillers };
  for (const k of CONTENT_DETAIL_BOOL_KEYS) {
    detail[k] = !!settings[k] && !whitelisted;
  }
  return detail;
}

export async function buildContentDetail(hostname, topHostname) {
  const settings = await getSettings();
  const killerMap = await getSiteKillers();
  return buildContentDetailFromCache(hostname, settings, killerMap, topHostname);
}
