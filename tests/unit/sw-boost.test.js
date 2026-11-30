import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle } from '../helpers/sw-harness.js';
import { DEFAULT_SETTINGS } from '../../lib/defaults.js';

let sw;
before(async () => { sw = await loadServiceWorker(); });

const boost = (tab, host) => sw.send({ type: 'BOOST_TAB', tabId: tab.id, host });
const boosted = async (tab) => (await sw.send({ type: 'GET_BOOST_STATUS', tabId: tab.id })).boosted;
const rulesFor = (tab) => sw.control.sessionRules().filter(r => r.condition.tabIds?.includes(tab.id));

test('BOOST_TAB installs image/script/media rules scoped to the tab', async () => {
  const tab = sw.control.addTab({ url: 'https://www.news.test/a' });
  const r = await boost(tab, 'www.news.test');
  assert.deepEqual(r, { ok: true });
  const types = rulesFor(tab).map(x => x.condition.resourceTypes[0]).sort();
  assert.deepEqual(types, ['image', 'media', 'script']);
  assert.equal(await boosted(tab), true);
});

test('re-boosting the same tab reuses its rule ids', async () => {
  const tab = sw.control.addTab({ url: 'https://re.test/' });
  await boost(tab, 're.test');
  const ids1 = rulesFor(tab).map(r => r.id).sort();
  await boost(tab, 're.test');
  assert.deepEqual(rulesFor(tab).map(r => r.id).sort(), ids1);
});

test('CLEAR_BOOST removes the rules', async () => {
  const tab = sw.control.addTab({ url: 'https://clear.test/' });
  await boost(tab, 'clear.test');
  await sw.send({ type: 'CLEAR_BOOST', tabId: tab.id });
  assert.equal(rulesFor(tab).length, 0);
  assert.equal(await boosted(tab), false);
});

test('navigating to another host clears the boost; same host keeps it', async () => {
  const tab = sw.control.addTab({ url: 'https://nav.test/' });
  await boost(tab, 'nav.test');
  sw.chrome.tabs.onUpdated.dispatch(tab.id, { url: 'https://m.nav.test/page' });
  await settle();
  assert.equal(await boosted(tab), true, 'subdomain keeps boost');
  sw.chrome.tabs.onUpdated.dispatch(tab.id, { url: 'https://elsewhere.test/' });
  await settle();
  assert.equal(await boosted(tab), false);
  assert.equal(rulesFor(tab).length, 0);
});

test('closing a boosted tab removes its rules', async () => {
  const tab = sw.control.addTab({ url: 'https://close.test/' });
  await boost(tab, 'close.test');
  sw.control.tabs.delete(tab.id);
  sw.chrome.tabs.onRemoved.dispatch(tab.id, {});
  await settle();
  assert.equal(rulesFor(tab).length, 0);
});

test('boost is refused for whitelisted hosts and mismatched tabs', async () => {
  await sw.send({ type: 'UPDATE_SETTINGS', settings: { ...DEFAULT_SETTINGS, whitelist: ['safe.test'] } });
  const a = sw.control.addTab({ url: 'https://safe.test/' });
  assert.equal((await boost(a, 'safe.test')).reason, 'whitelisted');
  const b = sw.control.addTab({ url: 'https://real.test/' });
  assert.equal((await boost(b, 'other.test')).reason, 'host_mismatch');
  assert.equal((await sw.send({ type: 'BOOST_TAB', tabId: -1, host: 'x.test' })).reason, 'invalid_tab');
});

test('with all 33 slots full, the least recently boosted tab is evicted', async () => {
  // Clear everything from earlier tests first.
  for (const r of sw.control.sessionRules()) {
    for (const id of r.condition.tabIds) await sw.send({ type: 'CLEAR_BOOST', tabId: id });
  }
  const tabs = [];
  for (let i = 0; i < 33; i++) {
    const t = sw.control.addTab({ url: `https://h${i}.test/` });
    tabs.push(t);
    await boost(t, `h${i}.test`);
    await settle(2); // distinct timestamps
  }
  await boost(tabs[0], 'h0.test'); // re-boost the oldest → now most recent
  const extra = sw.control.addTab({ url: 'https://extra.test/' });
  assert.equal((await boost(extra, 'extra.test')).ok, true);
  assert.equal(await boosted(tabs[0]), true, 're-boosted tab survives');
  assert.equal(await boosted(tabs[1]), false, 'least recently boosted is evicted');
  assert.equal(rulesFor(tabs[1]).length, 0);
  assert.equal(sw.control.sessionRules().length, 99);
});
