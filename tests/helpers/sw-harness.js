// Loads the real service-worker.js against a fresh fake chrome (chrome-mock.js).
//
// The SW reads `chrome` as a free global, so only ONE live instance can exist
// per process. node --test runs each test file in its own process; call
// loadServiceWorker() once per file (in `before`) and use distinct tab ids /
// hosts across tests in the same file.

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createChrome, extensionFetch, ROOT } from './chrome-mock.js';

export const NO_RESPONSE = Symbol('no-response');
export const POPUP_SENDER = Object.freeze({ id: 'testextid', url: 'chrome-extension://testextid/popup/popup.html' });

let loaded = false;

export async function loadServiceWorker({ install = true, manifest } = {}) {
  if (loaded) throw new Error('loadServiceWorker() may only be called once per test file');
  loaded = true;
  const { chrome, control } = createChrome({ manifest });
  globalThis.chrome = chrome;
  globalThis.fetch = extensionFetch;
  await import(pathToFileURL(path.join(ROOT, 'service-worker.js')).href);
  const sw = { chrome, control, send: (msg, sender) => send(chrome, msg, sender) };
  if (install) {
    chrome.runtime.onInstalled.dispatch({ reason: 'install' });
    await settle();
  }
  return sw;
}

// Delivers a runtime message the way Chrome does and resolves with the reply,
// or NO_RESPONSE when the handler never calls sendResponse (port closed).
export function send(chrome, msg, sender = POPUP_SENDER) {
  return new Promise((resolve) => {
    let responded = false;
    const sendResponse = (r) => { if (!responded) { responded = true; resolve(r); } };
    const results = chrome.runtime.onMessage.dispatch(msg, sender, sendResponse);
    const keepsOpen = results.some(r => r === true);
    if (!keepsOpen) setTimeout(() => { if (!responded) { responded = true; resolve(NO_RESPONSE); } }, 0);
  });
}

// Lets queued timers / storage events / async listener chains run.
export function settle(ms = 60) {
  return new Promise(r => setTimeout(r, ms));
}

export function tabSender(tab, { frameId = 0, url = tab.url, documentId } = {}) {
  return { id: 'testextid', tab: structuredClone(tab), frameId, url, documentId: documentId ?? `doc-${tab.id}-${frameId}` };
}
