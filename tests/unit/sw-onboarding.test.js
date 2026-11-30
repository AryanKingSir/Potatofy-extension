// The welcome / What's New page opens once per major version.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle } from '../helpers/sw-harness.js';

let sw;
before(async () => { sw = await loadServiceWorker({ install: false }); });

const opened = () => sw.control.createdTabs.filter(u => u.includes('onboarding/onboarding.html'));

test('a fresh install opens the welcome page', async () => {
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'install' });
  await settle(100);
  assert.deepEqual(opened(), ['chrome-extension://testextid/onboarding/onboarding.html?mode=install']);
});

test('a minor update does not open it again', async () => {
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '2.0.0' });
  await settle(100);
  assert.equal(opened().length, 1);
});

test('browser restarts never open it', async () => {
  sw.chrome.runtime.onStartup.dispatch();
  await settle(100);
  assert.equal(opened().length, 1);
});

test('updating from 1.x opens What\'s New once', async () => {
  await sw.chrome.storage.local.remove('onboardingShownMajor'); // as on a 1.x install
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '1.2.1' });
  await settle(100);
  assert.equal(opened().at(-1), 'chrome-extension://testextid/onboarding/onboarding.html?mode=update');
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '1.2.1' });
  await settle(100);
  assert.equal(opened().length, 2);
});
