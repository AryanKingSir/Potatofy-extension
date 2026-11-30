import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle, tabSender } from '../helpers/sw-harness.js';

let sw;
before(async () => { sw = await loadServiceWorker(); });

const stats = async () => (await sw.send({ type: 'GET_STATS' })).stats;

test('STATS_INCREMENT shows up in GET_STATS before any flush (hot-buffer overlay)', async () => {
  const tab = sw.control.addTab({ url: 'https://a.test/' });
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedRequests: 5, imagesLazied: 2 } }, tabSender(tab));
  const s = await stats();
  assert.equal(s.session.blockedRequests, 5);
  assert.equal(s.lifetime.blockedRequests, 5);
  assert.equal(s.session.imagesLazied, 2);
});

test('oversized, negative and internal-only increments are dropped', async () => {
  const before = await stats();
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedRequests: 1e15, blockedFonts: -3, realRamFreed: 999 } });
  const after = await stats();
  assert.equal(after.session.blockedRequests, before.session.blockedRequests);
  assert.equal(after.session.blockedFonts, before.session.blockedFonts);
  assert.equal(after.session.realRamFreed, before.session.realRamFreed);
});

test('the stats-flush alarm persists the hot buffer exactly once', async () => {
  const s0 = await stats();
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedFonts: 4 } });
  sw.control.fireAlarm('potatofy-stats-flush');
  await settle();
  sw.control.fireAlarm('potatofy-stats-flush'); // second flush must not re-add
  await settle();
  const stored = (await sw.chrome.storage.local.get('stats')).stats;
  assert.equal(stored.session.blockedFonts, (s0.session.blockedFonts || 0) + 4);
  assert.equal((await stats()).session.blockedFonts, (s0.session.blockedFonts || 0) + 4);
});

test('RESET_STATS session zeroes session but keeps lifetime', async () => {
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedRequests: 3 } });
  const r = await sw.send({ type: 'RESET_STATS', scope: 'session' });
  assert.equal(r.ok, true);
  const s = await stats();
  assert.equal(s.session.blockedRequests || 0, 0);
  assert.ok(s.lifetime.blockedRequests >= 3);
});

test('DNR poll classifies matches into the right counters', async () => {
  await sw.send({ type: 'RESET_STATS', scope: 'session' });
  const now = Date.now();
  sw.control.setMatchedRules([
    { rule: { ruleId: 1, rulesetId: 'static-blocking-rules' }, timeStamp: now, tabId: 1 },
    { rule: { ruleId: 100, rulesetId: 'font-blocking-rules' }, timeStamp: now, tabId: 1 },
    { rule: { ruleId: 110, rulesetId: 'font-blocking-rules' }, timeStamp: now, tabId: 1 },   // icon-font allow
    { rule: { ruleId: 5, rulesetId: 'first-party-cdn-rules' }, timeStamp: now, tabId: 1 },  // allow
    { rule: { ruleId: 10000, rulesetId: '_dynamic' }, timeStamp: now, tabId: 1 },           // whitelist allow
    { rule: { ruleId: 20000, rulesetId: '_dynamic' }, timeStamp: now, tabId: 1 },
    { rule: { ruleId: 20010, rulesetId: '_dynamic' }, timeStamp: now, tabId: 1 },
    { rule: { ruleId: 30002, rulesetId: '_session' }, timeStamp: now, tabId: 1 },           // boost media
  ]);
  sw.control.fireAlarm('potatofy-dnr-poll');
  await settle();
  const s = (await stats()).session;
  assert.equal(s.blockedRequests, 1);
  assert.equal(s.blockedFonts, 1);
  assert.equal(s.thirdPartyScriptsBlocked, 1);
  assert.equal(s.thirdPartyImagesBlocked, 1);
  assert.equal(s.mediaBlocked, 1);
  // A second poll with the same matches must not double count.
  sw.control.fireAlarm('potatofy-dnr-poll');
  await settle();
  assert.equal((await stats()).session.blockedRequests, 1);
});

test('GET_STATS returns savings computed from the counters', async () => {
  const r = await sw.send({ type: 'GET_STATS' });
  assert.ok(r.savings.session.ramBytes > 0);
  assert.equal(r.savings.session.ramBytes,
    r.savings.session.breakdown.real.ramBytes + r.savings.session.breakdown.estimated.ramBytes);
});

test('badge shows the session total', async () => {
  sw.control.fireAlarm('potatofy-stats-flush');
  await settle();
  assert.notEqual(sw.chrome.action.badgeText, '');
});
