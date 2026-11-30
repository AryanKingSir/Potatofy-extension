// Pushes settings changes to open tabs.

import { buildContentDetailFromCache } from './content-detail.js';
import { getSettings } from './settings.js';
import { getSiteKillers } from './site-killers.js';

// Broadcast settings update to every content script in every tab. Used by the
// chrome.storage.onChanged listener so popup/settings changes propagate without
// the old CustomEvent bus (which was the Finding 1 attack surface).
// chrome.tabs.sendMessage delivers to the ISOLATED-world content script via
// chrome.runtime.onMessage, which applies them and relays jsThrottleEnabled to
// the MAIN-world throttle snippet over postMessage.
//
// 1.1.3 — settings + killerMap are fetched ONCE per broadcast (was N times).
export async function broadcastSettingsUpdate() {
  let tabs, settings, killerMap;
  try {
    [tabs, settings, killerMap] = await Promise.all([
      chrome.tabs.query({}),
      getSettings(),
      getSiteKillers()
    ]);
  } catch (e) { return; }
  // N-5 — fan the per-tab sends out in parallel instead of awaiting each in a
  // serial loop. On a Pi with many tabs the serial version added up to a
  // noticeable broadcast latency; allSettled tolerates tabs without a content
  // script (chrome:// URLs etc.) the same way the old per-tab catch did.
  const sends = [];
  const detailByHost = new Map();
  for (const tab of tabs) {
    if (!tab.id || !tab.url) continue;
    // PERF-11 — skip discarded tabs: they have no live content script, so the
    // send just rejects (extra failed IPC + churn) for nothing.
    if (tab.discarded) continue;
    if (!/^https?:/.test(tab.url)) continue;
    let hostname = '';
    try { hostname = new URL(tab.url).hostname; } catch (e) { continue; }
    // PERF-02 — many tabs on one host share the same detail; build it once.
    let detail = detailByHost.get(hostname);
    if (!detail) {
      detail = buildContentDetailFromCache(hostname, settings, killerMap);
      detailByHost.set(hostname, detail);
    }
    // BUG-14 — restrict to the top-level frame (frameId 0). chrome.tabs.sendMessage
    // with no frameId delivers to every frame in the tab, so a `detail` computed
    // from the top-level tab.url would overwrite a cross-origin iframe's own
    // correctly host-scoped settings (set via GET_CONTENT_SETTINGS at frame init)
    // with the wrong domain's whitelist/killer state.
    sends.push(chrome.tabs.sendMessage(tab.id, { type: 'POTATOFY_SETTINGS_UPDATE', detail }, { frameId: 0 }));
    // Sub-frames can't use the top-frame detail, so ping every frame and let
    // each sub-frame re-request its own host-scoped settings (the top frame
    // ignores this ping). Without it, whitelisting or toggling never reached
    // iframes until the page was reloaded.
    sends.push(chrome.tabs.sendMessage(tab.id, { type: 'POTATOFY_SETTINGS_REFRESH' }));
  }
  await Promise.allSettled(sends);
}

// 1.1.3 — coalesce rapid settings changes so 5 quick toggles produce 1
// broadcast instead of 5. 50ms is short enough to feel instant but long
// enough to merge a typical click burst.
export let broadcastTimer = null;
export function scheduleBroadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcastSettingsUpdate();
  }, 50);
}
