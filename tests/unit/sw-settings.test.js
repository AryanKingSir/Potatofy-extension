import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle, tabSender, NO_RESPONSE } from '../helpers/sw-harness.js';
import { DEFAULT_SETTINGS } from '../../lib/defaults.js';

let sw;
before(async () => { sw = await loadServiceWorker(); });

const update = (settings) => sw.send({ type: 'UPDATE_SETTINGS', settings });
const getSettings = async () => (await sw.send({ type: 'GET_SETTINGS' })).settings;

test('fresh install stores the defaults', async () => {
  const s = await getSettings();
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    assert.deepEqual(s[k], v, `default for ${k}`);
  }
});

test('install enables the static rulesets and creates the four alarms', async () => {
  assert.ok(sw.control.enabledRulesets.has('static-blocking-rules'));
  assert.ok(sw.control.enabledRulesets.has('font-blocking-rules'));
  const names = (await sw.chrome.alarms.getAll()).map(a => a.name).sort();
  assert.deepEqual(names, ['potatofy-dnr-poll', 'potatofy-idle-check', 'potatofy-memory-pressure', 'potatofy-stats-flush']);
});

test('UPDATE_SETTINGS drops unknown keys and wrong-typed or out-of-range values', async () => {
  const r = await update({ ...DEFAULT_SETTINGS, evil: 1, jsThrottleEnabled: 'yes', idleThresholdMinutes: 7, memoryPressureThresholdMB: 750 });
  assert.equal(r.ok, true);
  const s = await getSettings();
  assert.equal(s.evil, undefined);
  assert.equal(s.jsThrottleEnabled, DEFAULT_SETTINGS.jsThrottleEnabled);
  assert.equal(s.idleThresholdMinutes, DEFAULT_SETTINGS.idleThresholdMinutes);
  assert.equal(s.memoryPressureThresholdMB, 750);
});

test('a 1.x whitelist sent to UPDATE_SETTINGS becomes normalized paused site rules with DNR allow rules', async () => {
  await update({ ...DEFAULT_SETTINGS, whitelist: ['WWW.Example.com ', 'example.com', 'bad host', 'sub.foo.org', '8.8.8.8', '192.168.1.5'] });
  const s = await getSettings();
  assert.equal(s.whitelist, undefined);
  assert.deepEqual(s.siteRules, {
    'example.com': { paused: true }, 'sub.foo.org': { paused: true }, '192.168.1.5': { paused: true },
  });
  const rules = sw.control.dynamicRules();
  const allow = rules.filter(r => r.id >= 10000 && r.id < 10200).map(r => r.condition.initiatorDomains[0]);
  const frame = rules.filter(r => r.id >= 10200 && r.id < 10400).map(r => r.condition.requestDomains[0]);
  // Bare IPs are kept for bookkeeping but not emitted as DNR initiator rules.
  assert.deepEqual(allow, ['example.com', 'sub.foo.org']);
  assert.deepEqual(frame, ['example.com', 'sub.foo.org']);
});

test('3rd-party block rules follow their toggles', async () => {
  await update({ ...DEFAULT_SETTINGS, thirdPartyScriptBlockEnabled: true, foregroundPotatoEnabled: false });
  let ids = sw.control.dynamicRules().map(r => r.id);
  assert.ok(ids.includes(20000));
  assert.ok(!ids.includes(20001));
  await update({ ...DEFAULT_SETTINGS, thirdPartyScriptBlockEnabled: false, foregroundPotatoEnabled: true });
  ids = sw.control.dynamicRules().map(r => r.id);
  assert.ok(!ids.includes(20000));
  assert.ok(ids.includes(20001));
});

test('blockingEnabled toggles the static rulesets', async () => {
  await update({ ...DEFAULT_SETTINGS, blockingEnabled: false });
  assert.ok(!sw.control.enabledRulesets.has('static-blocking-rules'));
  await update({ ...DEFAULT_SETTINGS, blockingEnabled: true });
  assert.ok(sw.control.enabledRulesets.has('static-blocking-rules'));
});

test('privileged messages from a tab sender get no response', async () => {
  const tab = sw.control.addTab({ url: 'https://evil.test/' });
  for (const type of ['UPDATE_SETTINGS', 'GET_SETTINGS', 'GET_STATS', 'RESET_STATS', 'BOOST_TAB', 'TOGGLE_POTATO_SITE']) {
    assert.equal(await sw.send({ type, settings: DEFAULT_SETTINGS }, tabSender(tab)), NO_RESPONSE, type);
  }
});

test('extension pages opened in a tab (options/onboarding) may send privileged messages', async () => {
  const tab = sw.control.addTab({ url: 'chrome-extension://testextid/options/options.html' });
  const r = await sw.send({ type: 'GET_SETTINGS' }, tabSender(tab));
  assert.notEqual(r, NO_RESPONSE);
  assert.equal(typeof r.settings, 'object');
});

test('a content script in a page whose tab URL is an extension page is still refused', async () => {
  // The frame's own URL (sender.url) decides, not the tab's.
  const tab = sw.control.addTab({ url: 'chrome-extension://testextid/options/options.html' });
  const r = await sw.send({ type: 'GET_SETTINGS' }, tabSender(tab, { frameId: 2, url: 'https://ad.test/frame' }));
  assert.equal(r, NO_RESPONSE);
});

test('another extension\'s pages are refused', async () => {
  const tab = sw.control.addTab({ url: 'chrome-extension://otherext/page.html' });
  const r = await sw.send({ type: 'GET_SETTINGS' }, { ...tabSender(tab), id: 'otherext' });
  assert.equal(r, NO_RESPONSE);
});

test('a settings change broadcasts to http tabs, top frame detail + sub-frame refresh', async () => {
  const tab = sw.control.addTab({ url: 'https://www.youtube.com/watch?v=x' });
  sw.control.tabMessages.length = 0;
  await update({ ...DEFAULT_SETTINGS, whitelist: [] });
  await settle(120);
  const mine = sw.control.tabMessages.filter(m => m.tabId === tab.id);
  const top = mine.find(m => m.msg.type === 'POTATOFY_SETTINGS_UPDATE');
  assert.ok(top, 'top-frame update sent');
  assert.deepEqual(top.opts, { frameId: 0 });
  assert.ok(top.msg.detail.siteKillers.length > 0, 'youtube site killers included');
  assert.ok(mine.some(m => m.msg.type === 'POTATOFY_SETTINGS_REFRESH'));
});

test('TOGGLE_POTATO_SITE writes contentSettings block patterns and clears them again', async () => {
  const r = await sw.send({ type: 'TOGGLE_POTATO_SITE', host: 'www.Heavy.com', js: true });
  assert.equal(r.ok, true);
  const js = sw.chrome.contentSettings.javascript._rules;
  assert.equal(js.get('*://*.heavy.com/*'), 'block');
  assert.equal(js.get('*://heavy.com/*'), 'block');
  assert.deepEqual((await getSettings()).siteRules['heavy.com'], { jsBlocked: true });
  await sw.send({ type: 'TOGGLE_POTATO_SITE', host: 'heavy.com', js: false });
  assert.equal(js.size, 0);
  assert.equal((await getSettings()).siteRules['heavy.com'], undefined);
});

test('a whitelisted site is exempt from potato-mode blocks', async () => {
  await sw.send({ type: 'TOGGLE_POTATO_SITE', host: 'calm.com', img: true });
  await update({ ...DEFAULT_SETTINGS, whitelist: ['calm.com'] });
  assert.equal(sw.chrome.contentSettings.images._rules.size, 0);
});
