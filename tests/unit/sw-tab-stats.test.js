// Per-tab "this page" counters (GET_TAB_STATS).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle, tabSender, NO_RESPONSE } from '../helpers/sw-harness.js';

let sw;
before(async () => { sw = await loadServiceWorker(); });

const tabStats = async (tab) => (await sw.send({ type: 'GET_TAB_STATS', tabId: tab.id })).counts;
const match = (ruleId, rulesetId, tabId, timeStamp = Date.now()) => ({ rule: { ruleId, rulesetId }, tabId, timeStamp });

test('content-script stats count toward the sending tab only', async () => {
  const a = sw.control.addTab({ url: 'https://a.test/page' });
  const b = sw.control.addTab({ url: 'https://b.test/page' });
  await sw.send({ type: 'STATS_INCREMENT', patch: { imagesLazied: 4, videosPreloadNoned: 1 } }, tabSender(a));
  assert.deepEqual(await tabStats(a), { imagesLazied: 4, videosPreloadNoned: 1 });
  assert.deepEqual(await tabStats(b), {});
});

test('DNR matches are attributed to their tab', async () => {
  const t = sw.control.addTab({ url: 'https://news.test/' });
  sw.control.setMatchedRules([
    match(1, 'static-blocking-rules', t.id),
    match(1, 'static-blocking-rules', t.id),
    match(100, 'font-blocking-rules', t.id),
    match(1, 'static-blocking-rules', -1), // not in a tab (e.g. a service worker)
  ]);
  sw.control.fireAlarm('potatofy-dnr-poll');
  await settle();
  assert.deepEqual(await tabStats(t), { blockedRequests: 2, blockedFonts: 1 });
});

test('a new page load starts the counts over', async () => {
  const t = sw.control.addTab({ url: 'https://nav.test/one' });
  await sw.send({ type: 'STATS_INCREMENT', patch: { prefetchStripped: 3 } }, tabSender(t));
  sw.chrome.tabs.onUpdated.dispatch(t.id, { status: 'loading', url: 'https://nav.test/two' });
  await settle(5);
  assert.deepEqual(await tabStats(t), {});
});

test('late stats from the previous page are not credited to the new one', async () => {
  const t = sw.control.addTab({ url: 'https://late.test/old' });
  const oldPage = tabSender(t);
  const loadedAt = Date.now();
  await settle(5);
  sw.chrome.tabs.onUpdated.dispatch(t.id, { status: 'loading', url: 'https://late.test/new' });
  sw.control.tabs.get(t.id).url = 'https://late.test/new';
  await settle(5);
  // The old document's pagehide flush arrives after the navigation started.
  await sw.send({ type: 'STATS_INCREMENT', patch: { autoplayKilled: 2 } },
    { ...oldPage, tab: { ...oldPage.tab, url: 'https://late.test/new' } });
  // A blocked request the old page made before navigating, polled afterwards.
  sw.control.setMatchedRules([match(1, 'static-blocking-rules', t.id, loadedAt)]);
  sw.control.fireAlarm('potatofy-dnr-poll');
  await settle();
  assert.deepEqual(await tabStats(t), {});
  // …while the global counters still count both.
  const g = (await sw.send({ type: 'GET_STATS' })).stats.session;
  assert.ok(g.autoplayKilled >= 2);
});

test('closing a tab drops its counts', async () => {
  const t = sw.control.addTab({ url: 'https://close.test/' });
  await sw.send({ type: 'STATS_INCREMENT', patch: { imagesLazied: 1 } }, tabSender(t));
  sw.control.tabs.delete(t.id);
  sw.chrome.tabs.onRemoved.dispatch(t.id, {});
  await settle(5);
  assert.deepEqual(await tabStats(t), {});
});

test('counts survive a service-worker restart (session storage mirror)', async () => {
  const t = sw.control.addTab({ url: 'https://persist.test/' });
  await sw.send({ type: 'STATS_INCREMENT', patch: { animationsKilled: 1 } }, tabSender(t));
  await settle(1200); // debounced mirror write
  const { tabStats: mirror } = await sw.chrome.storage.session.get('tabStats');
  assert.deepEqual(mirror[String(t.id)].counts, { animationsKilled: 1 });
});

test('GET_TAB_STATS is privileged', async () => {
  const t = sw.control.addTab({ url: 'https://evil.test/' });
  assert.equal(await sw.send({ type: 'GET_TAB_STATS', tabId: t.id }, tabSender(t)), NO_RESPONSE);
});

test('GET_TAB_STATS with refresh polls at most once a minute', async () => {
  let calls = 0;
  const orig = sw.chrome.declarativeNetRequest.getMatchedRules;
  sw.chrome.declarativeNetRequest.getMatchedRules = async (f) => { calls++; return orig(f); };
  try {
    const t = sw.control.addTab({ url: 'https://quota.test/' });
    await sw.chrome.storage.session.remove('dnrPollAt');
    await sw.send({ type: 'GET_TAB_STATS', tabId: t.id, refresh: true });
    await sw.send({ type: 'GET_TAB_STATS', tabId: t.id, refresh: true });
    assert.equal(calls, 1);
  } finally {
    sw.chrome.declarativeNetRequest.getMatchedRules = orig;
  }
});
