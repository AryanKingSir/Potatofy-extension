// Per-tab activity timestamps and unsaved-input flags.


// ---------- Tab activity ----------

export const tabLastActive = new Map();
export let tabLastActiveDirty = false;

export async function rehydrateTabLastActive() {
  try {
    const s = await chrome.storage.session.get('tabLastActive');
    const obj = s.tabLastActive || {};
    tabLastActive.clear();
    for (const [k, v] of Object.entries(obj)) {
      const tabId = Number(k);
      if (Number.isFinite(tabId) && tabId >= 0) tabLastActive.set(tabId, v);
    }
  } catch (e) { console.warn('[Potatofy] rehydrateTabLastActive failed:', e); }
}

export let persistTabTimer = null;
// PERF-12 / QA-09 — persist tab activity EVENT-DRIVEN (debounced) instead of via a
// dedicated 1-min wake alarm (which kept the SW from ever suspending) and without
// relying on the unreliable onSuspend (which can't await async work). A pending
// setTimeout keeps the SW alive until it fires (same pattern as scheduleBroadcast),
// so the debounced write lands; the debounce coalesces rapid tab switches into one
// write (kind to SD-card-backed Pi storage).
export function schedulePersistTabLastActive() {
  if (persistTabTimer) return;
  persistTabTimer = setTimeout(() => {
    persistTabTimer = null;
    persistTabLastActive().catch(() => {});
  }, 2000);
}

export function updateTabActivity(tabId) {
  if (typeof tabId !== 'number') return;
  tabLastActive.set(tabId, Date.now());
  tabLastActiveDirty = true;
  schedulePersistTabLastActive();
}

export function removeTabActivity(tabId) {
  if (tabLastActive.delete(tabId)) {
    tabLastActiveDirty = true;
    schedulePersistTabLastActive();
  }
}

export async function persistTabLastActive() {
  if (!tabLastActiveDirty) return;
  const obj = Object.fromEntries(tabLastActive);
  try {
    await chrome.storage.session.set({ tabLastActive: obj });
    tabLastActiveDirty = false; // only clear after the write succeeds
  } catch (e) { console.warn('[Potatofy] persistTabLastActive failed:', e); }
}

// ---------- Unsaved-edit tabs (M1) ----------
// Tabs where the user has typed into a form field / editor since the page
// loaded (reported once per document by the content script via FORM_DIRTY).
// chrome.tabs.discard force-discards and would throw that input away, unlike
// Chrome's own discarder, so these tabs are skipped. Cleared when the tab
// navigates (status 'loading') or closes. Mirrored to session storage because
// the worker's memory doesn't survive suspension.
export const dirtyTabs = new Set();

export async function rehydrateDirtyTabs() {
  try {
    const s = await chrome.storage.session.get('dirtyTabs');
    dirtyTabs.clear();
    for (const id of (Array.isArray(s.dirtyTabs) ? s.dirtyTabs : [])) {
      if (Number.isInteger(id) && id >= 0) dirtyTabs.add(id);
    }
  } catch (e) { console.warn('[Potatofy] rehydrateDirtyTabs failed:', e); }
}

export function persistDirtyTabs() {
  chrome.storage.session.set({ dirtyTabs: [...dirtyTabs] })
    .catch(e => console.warn('[Potatofy] persistDirtyTabs failed:', e));
}

export function setTabDirty(tabId, dirty) {
  if (typeof tabId !== 'number') return;
  if (dirty ? dirtyTabs.has(tabId) : !dirtyTabs.has(tabId)) return;
  if (dirty) dirtyTabs.add(tabId); else dirtyTabs.delete(tabId);
  persistDirtyTabs();
}
