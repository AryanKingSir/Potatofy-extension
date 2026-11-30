// Daily history for the options page chart.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle } from '../helpers/sw-harness.js';

let sw;
before(async () => { sw = await loadServiceWorker(); });

const dayKey = (d) => d.toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
const flush = async () => { sw.control.fireAlarm('potatofy-stats-flush'); await settle(); };

test('a flush adds its amounts to today', async () => {
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedRequests: 3, imagesLazied: 2 } });
  await flush();
  const { statsDaily } = await sw.chrome.storage.local.get('statsDaily');
  assert.deepEqual(statsDaily[dayKey(new Date())], { blockedRequests: 3, imagesLazied: 2 });
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedRequests: 1 } });
  await flush();
  const again = (await sw.chrome.storage.local.get('statsDaily')).statsDaily;
  assert.equal(again[dayKey(new Date())].blockedRequests, 4);
});

test('GET_STATS returns the last 30 days, oldest first, empty days included', async () => {
  const r = await sw.send({ type: 'GET_STATS' });
  assert.equal(r.daily.length, 30);
  assert.equal(r.daily.at(-1).day, dayKey(new Date()));
  assert.ok(r.daily.at(-1).savings.ramBytes > 0);
  assert.equal(r.daily[0].savings.ramBytes, 0);
});

test('history is trimmed to 30 days', async () => {
  const old = {};
  for (let i = 1; i <= 45; i++) {
    const d = new Date(); d.setDate(d.getDate() - i);
    old[dayKey(d)] = { blockedRequests: 1 };
  }
  await sw.chrome.storage.local.set({ statsDaily: old });
  await sw.send({ type: 'STATS_INCREMENT', patch: { blockedFonts: 1 } });
  await flush();
  const { statsDaily } = await sw.chrome.storage.local.get('statsDaily');
  assert.equal(Object.keys(statsDaily).length, 30);
});

test('resetting all-time stats clears the history; session reset keeps it', async () => {
  await sw.send({ type: 'RESET_STATS', scope: 'session' });
  assert.ok(Object.keys((await sw.chrome.storage.local.get('statsDaily')).statsDaily).length > 0);
  await sw.send({ type: 'RESET_STATS', scope: 'lifetime' });
  const { statsDaily } = await sw.chrome.storage.local.get('statsDaily');
  assert.deepEqual(statsDaily, {});
});
