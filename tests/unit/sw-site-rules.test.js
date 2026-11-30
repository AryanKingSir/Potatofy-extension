// SET_SITE_RULE and how site rules reach content scripts, DNR and discarding.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle, tabSender, NO_RESPONSE } from '../helpers/sw-harness.js';
import { DEFAULT_SETTINGS } from '../../lib/defaults.js';

let sw;
before(async () => { sw = await loadServiceWorker(); });

const setRule = (host, rule) => sw.send({ type: 'SET_SITE_RULE', host, rule });
const rules = async () => (await sw.send({ type: 'GET_SETTINGS' })).settings.siteRules;
const gcs = (tab, opts) => sw.send({ type: 'GET_CONTENT_SETTINGS' }, tabSender(tab, opts));

test('SET_SITE_RULE stores a normalized, validated rule', async () => {
  const r = await setRule('WWW.Video.test', {
    overrides: { videoPauseEnabled: false, memoryPressureEnabled: false, bogus: true, jsThrottleEnabled: 'no' },
    paused: 'yes',
  });
  assert.equal(r.ok, true);
  assert.deepEqual((await rules())['video.test'], { overrides: { videoPauseEnabled: false } });
});

test('rule: null (or an empty rule) deletes it', async () => {
  await setRule('gone.test', { paused: true });
  assert.ok((await rules())['gone.test']);
  await setRule('gone.test', null);
  assert.equal((await rules())['gone.test'], undefined);
});

test('invalid hosts are refused', async () => {
  assert.equal((await setRule('not a host', { paused: true })).ok, false);
  assert.equal((await setRule('8.8.8.8', { paused: true })).ok, false);
});

test('SET_SITE_RULE is privileged', async () => {
  const tab = sw.control.addTab({ url: 'https://evil.test/' });
  assert.equal(await sw.send({ type: 'SET_SITE_RULE', host: 'evil.test', rule: { paused: true } }, tabSender(tab)), NO_RESPONSE);
});

test('a content override reaches the content script; other features keep global values', async () => {
  const tab = sw.control.addTab({ url: 'https://video.test/watch' });
  const r = await gcs(tab);
  assert.equal(r.detail.videoPauseEnabled, false);
  assert.equal(r.detail.jsThrottleEnabled, DEFAULT_SETTINGS.jsThrottleEnabled);
});

test('an override can force a globally-off feature on for one site', async () => {
  assert.equal(DEFAULT_SETTINGS.imageLowQualityEnabled, false);
  await setRule('slow.test', { overrides: { imageLowQualityEnabled: true } });
  const tab = sw.control.addTab({ url: 'https://slow.test/' });
  assert.equal((await gcs(tab)).detail.imageLowQualityEnabled, true);
});

test('pausing a site adds DNR allow rules; unpausing removes them', async () => {
  await setRule('pause.test', { paused: true });
  const has = () => sw.control.dynamicRules().some(r => r.condition.initiatorDomains?.[0] === 'pause.test');
  assert.equal(has(), true);
  await setRule('pause.test', null);
  assert.equal(has(), false);
});

test('a site rule edit triggers a broadcast to open tabs', async () => {
  const tab = sw.control.addTab({ url: 'https://live.test/' });
  sw.control.tabMessages.length = 0;
  await setRule('live.test', { overrides: { animationKillEnabled: false } });
  await settle(120);
  const upd = sw.control.tabMessages.find(m => m.tabId === tab.id && m.msg.type === 'POTATOFY_SETTINGS_UPDATE');
  assert.ok(upd);
  assert.equal(upd.msg.detail.animationKillEnabled, false);
});

test('UPDATE_SETTINGS without siteRules keeps the stored rules', async () => {
  const before = await rules();
  const { settings } = await sw.send({ type: 'GET_SETTINGS' });
  delete settings.siteRules;
  await sw.send({ type: 'UPDATE_SETTINGS', settings: { ...settings, prefetchStripEnabled: false } });
  assert.deepEqual(await rules(), before);
});

test('a malformed siteRules value in UPDATE_SETTINGS keeps the stored rules', async () => {
  const before = await rules();
  assert.ok(Object.keys(before).length > 0);
  const { settings } = await sw.send({ type: 'GET_SETTINGS' });
  for (const bad of ['not-an-object', ['a.test'], null, 42]) {
    await sw.send({ type: 'UPDATE_SETTINGS', settings: { ...settings, siteRules: bad } });
    assert.deepEqual(await rules(), before, JSON.stringify(bad));
  }
});

test('tab suspension override: off protects a site; on works even when suspension is off globally', async () => {
  for (const t of [...sw.control.tabs.values()]) sw.control.tabs.delete(t.id);
  const win = sw.control.addWindow({ id: 70, focused: true });
  const old = Date.now() - 60 * 60 * 1000;
  const keep = sw.control.addTab({ windowId: win, url: 'https://keep.test/', lastAccessed: old });
  const plain = sw.control.addTab({ windowId: win, url: 'https://plain.test/', lastAccessed: old });
  const forced = sw.control.addTab({ windowId: win, url: 'https://forced.test/', lastAccessed: old });
  await setRule('keep.test', { overrides: { tabSuspendEnabled: false } });
  await setRule('forced.test', { overrides: { tabSuspendEnabled: true } });
  const { settings } = await sw.send({ type: 'GET_SETTINGS' });
  await sw.send({ type: 'UPDATE_SETTINGS', settings: { ...settings, tabSuspendEnabled: false } });

  sw.control.fireAlarm('potatofy-idle-check');
  await settle(900);
  assert.equal(sw.control.tabs.get(forced.id).discarded, true, 'forced on');
  assert.equal(sw.control.tabs.get(plain.id).discarded, false, 'global off');
  assert.equal(sw.control.tabs.get(keep.id).discarded, false, 'forced off');

  await sw.send({ type: 'DISCARD_NOW' });
  assert.equal(sw.control.tabs.get(plain.id).discarded, true, 'Suspend now ignores the global toggle');
  assert.equal(sw.control.tabs.get(keep.id).discarded, false, 'but respects the site opt-out');
});

test('boost is refused on a paused site', async () => {
  await setRule('nob.test', { paused: true });
  const tab = sw.control.addTab({ url: 'https://nob.test/' });
  assert.equal((await sw.send({ type: 'BOOST_TAB', tabId: tab.id, host: 'nob.test' })).reason, 'whitelisted');
});
