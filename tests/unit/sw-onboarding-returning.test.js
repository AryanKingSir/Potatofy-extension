// An "install" event on a profile that already has Potatofy settings (e.g. an
// unpacked copy reloaded from a new folder) is a returning user: What's New,
// not the first-run page, and no preset applied over their settings.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle } from '../helpers/sw-harness.js';

let sw;
before(async () => {
  sw = await loadServiceWorker({ install: false });
  await sw.chrome.storage.local.set({ settings: { blockingEnabled: true, idleThresholdMinutes: 10, whitelist: ['a.test'] } });
  sw.control.setMemory({ capacity: 3.5 * 1024 ** 3 }); // would suggest Max on a fresh install
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'install' });
  await settle(100);
});

test('opens What\'s New', () => {
  assert.deepEqual(sw.control.createdTabs.filter(u => u.includes('onboarding')),
    ['chrome-extension://testextid/onboarding/onboarding.html?mode=update']);
});

test('keeps the user\'s settings (no preset applied)', async () => {
  const { settings } = await sw.chrome.storage.local.get('settings');
  assert.equal(settings.idleThresholdMinutes, 10);
  assert.equal(settings.thirdPartyScriptBlockEnabled, false);
  assert.deepEqual(settings.siteRules, { 'a.test': { paused: true } });
});
