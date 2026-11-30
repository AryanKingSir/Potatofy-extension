// rules/site-killers.json loader (cached for the worker lifetime).

export const SITE_KILLERS_URL = chrome.runtime.getURL('rules/site-killers.json');

// In-memory cache of site-killers.json. Loaded once per SW wake; survives
// for the SW's lifetime. Re-fetched on the next wake since SW termination
// drops the cache.
export let siteKillerCache = null;
export async function getSiteKillers() {
  if (siteKillerCache !== null) return siteKillerCache;
  try {
    const res = await fetch(SITE_KILLERS_URL);
    siteKillerCache = await res.json();
  } catch (e) {
    // Do not cache the failure — leave siteKillerCache null so the next call
    // retries the fetch instead of permanently disabling site killers.
    return {};
  }
  return siteKillerCache;
}

// Drops the cached copy, e.g. after an extension update ships a new file.
export function resetSiteKillerCache() {
  siteKillerCache = null;
}
