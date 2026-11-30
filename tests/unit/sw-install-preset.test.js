// A fresh install on a low-RAM device starts from the Max preset.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle } from '../helpers/sw-harness.js';
import { detectPreset } from '../../lib/presets.js';

let sw;
before(async () => {
  sw = await loadServiceWorker({ install: false });
  sw.control.setMemory({ capacity: 3.7 * 1024 ** 3 }); // a "4 GB" Raspberry Pi
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'install' });
  await settle(100);
});

test('install applies the preset suggested by device RAM', async () => {
  const { settings } = await sw.chrome.storage.local.get('settings');
  assert.equal(detectPreset(settings), 'max');
  assert.equal(settings.thirdPartyScriptBlockEnabled, true);
  assert.equal(settings.schemaVersion, 2);
});

test('the preset\'s 3rd-party blocks are live DNR rules', async () => {
  const ids = sw.control.dynamicRules().map(r => r.id);
  assert.ok(ids.includes(20000));
  assert.ok(ids.includes(20001));
});

test('a later update does not re-apply the preset over user changes', async () => {
  const { settings } = await sw.chrome.storage.local.get('settings');
  await sw.send({ type: 'UPDATE_SETTINGS', settings: { ...settings, foregroundPotatoEnabled: false } });
  sw.chrome.runtime.onInstalled.dispatch({ reason: 'update' });
  await settle(100);
  const after = (await sw.chrome.storage.local.get('settings')).settings;
  assert.equal(after.foregroundPotatoEnabled, false);
});
