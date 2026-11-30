// Upgrading from 1.2.1: stored whitelist + potatoSites become siteRules.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle, tabSender } from '../helpers/sw-harness.js';

// A real-shaped 1.2.1 settings blob (no schemaVersion).
const V1 = {
  blockingEnabled: true, tabSuspendEnabled: false, idleThresholdMinutes: 10,
  memoryPressureEnabled: true, memoryPressureThresholdMB: 750,
  jsThrottleEnabled: true, animationKillEnabled: false, imageLazyEnabled: true,
  imageLowQualityEnabled: false, autoplayKillEnabled: true, videoPauseEnabled: true,
  videoPreloadNoneEnabled: true, prefetchStripEnabled: true,
  thirdPartyScriptBlockEnabled: true, foregroundPotatoEnabled: false, siteKillersEnabled: true,
  useCloudSync: false, syncHostsToCloud: false,
  whitelist: ['bank.test', 'WWW.Mail.test', 'not a host'],
  potatoSites: { 'heavy.test': { js: true, img: false }, 'bank.test': { js: false, img: true }, 'idle.test': { js: false, img: false } },
};

let sw;
before(async () => {
  sw = await loadServiceWorker({ install: false });
  await sw.chrome.storage.local.set({ settings: V1, privacyAccepted: true });
  // Before bootstrap has run, a wake-time read already sees the converted shape.
  const early = (await sw.send({ type: 'GET_SETTINGS' })).settings;
  assert.equal(early.schemaVersion, 2);
  assert.ok(early.siteRules['bank.test'].paused);
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '1.2.1' });
  await settle(100);
});

const stored = async () => (await sw.chrome.storage.local.get('settings')).settings;

test('stored settings are rewritten in the 2.0 shape', async () => {
  const s = await stored();
  assert.equal(s.schemaVersion, 2);
  assert.equal(s.whitelist, undefined);
  assert.equal(s.potatoSites, undefined);
  assert.deepEqual(s.siteRules, {
    'bank.test': { paused: true, imagesBlocked: true },
    'mail.test': { paused: true },
    'heavy.test': { jsBlocked: true },
  });
});

test('every other setting is kept as the user had it (no preset applied on update)', async () => {
  const s = await stored();
  for (const k of ['tabSuspendEnabled', 'idleThresholdMinutes', 'memoryPressureThresholdMB',
    'animationKillEnabled', 'thirdPartyScriptBlockEnabled']) {
    assert.deepEqual(s[k], V1[k], k);
  }
});

test('paused sites get DNR allow rules, JS/image blocks get contentSettings', async () => {
  const paused = sw.control.dynamicRules().find(r => r.id === 10000);
  assert.deepEqual(paused.condition.topDomains, ['bank.test', 'mail.test']);
  // 1.x per-host ids (10003+, 10200+) are gone.
  assert.ok(sw.control.dynamicRules().every(r => r.id <= 10002 || r.id >= 10010));
  assert.equal(sw.chrome.contentSettings.javascript._rules.get('*://heavy.test/*'), 'block');
  // bank.test is paused, so its leftover image block is not applied.
  assert.equal(sw.chrome.contentSettings.images._rules.size, 0);
});

test('a paused site still turns every content feature off', async () => {
  const tab = sw.control.addTab({ url: 'https://www.bank.test/login' });
  const r = await sw.send({ type: 'GET_CONTENT_SETTINGS' }, tabSender(tab));
  assert.equal(r.detail.jsThrottleEnabled, false);
  assert.equal(r.detail.imageLazyEnabled, false);
});

test('migration is idempotent across another update', async () => {
  const before = await stored();
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'update', previousVersion: '2.0.0' });
  await settle(100);
  assert.deepEqual(await stored(), before);
});
