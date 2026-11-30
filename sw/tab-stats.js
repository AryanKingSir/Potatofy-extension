// Per-tab "this page" counters for the popup. Each tab's counts restart when
// it starts loading a new page. Mirrored to session storage (debounced)
// because the worker's memory doesn't survive suspension.

const tabStats = new Map(); // tabId -> { since: ms, counts: { key: n } }
let persistTimer = null;

export async function rehydrateTabStats() {
  try {
    const { tabStats: obj } = await chrome.storage.session.get('tabStats');
    tabStats.clear();
    for (const [k, v] of Object.entries(obj || {})) {
      const id = Number(k);
      if (Number.isInteger(id) && id >= 0 && v && typeof v === 'object' && v.counts && typeof v.counts === 'object') {
        tabStats.set(id, { since: Number(v.since) || 0, counts: { ...v.counts } });
      }
    }
  } catch (e) { console.warn('[Potatofy] rehydrateTabStats failed:', e); }
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    chrome.storage.session.set({ tabStats: Object.fromEntries(tabStats) })
      .catch(e => console.warn('[Potatofy] tabStats persist failed:', e));
  }, 1000);
}

// A new page started loading in the tab.
export function resetTabStats(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  tabStats.set(tabId, { since: Date.now(), counts: {} });
  schedulePersist();
}

export function removeTabStats(tabId) {
  if (tabStats.delete(tabId)) schedulePersist();
}

// `at` is when the counted event happened: events from before the tab's
// current page started loading belong to the previous page and are dropped.
export function addTabStats(tabId, patch, at = Date.now()) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  let entry = tabStats.get(tabId);
  if (!entry) { entry = { since: 0, counts: {} }; tabStats.set(tabId, entry); }
  if (at < entry.since) return;
  let any = false;
  for (const [k, v] of Object.entries(patch)) {
    if (!(Number.isFinite(v) && v > 0)) continue;
    entry.counts[k] = (entry.counts[k] || 0) + v;
    any = true;
  }
  if (any) schedulePersist();
}

export function getTabStats(tabId) {
  const entry = tabStats.get(tabId);
  return entry ? { ...entry.counts } : {};
}

// True when a content-script message comes from the tab's CURRENT document. A
// navigating page's final pagehide flush arrives after the tab already shows
// the next URL; its counts belong to the old page. (Hash changes don't count
// as a new page.)
export function isCurrentDocument(sender) {
  if (!sender || !sender.tab || !sender.url || !sender.tab.url) return false;
  const strip = (u) => String(u).split('#')[0];
  return strip(sender.url) === strip(sender.tab.url);
}
