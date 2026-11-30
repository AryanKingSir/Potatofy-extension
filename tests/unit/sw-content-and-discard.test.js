import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadServiceWorker, settle, tabSender } from '../helpers/sw-harness.js';
import { DEFAULT_SETTINGS } from '../../lib/defaults.js';

let sw;
before(async () => {
  sw = await loadServiceWorker();
  await sw.send({ type: 'UPDATE_SETTINGS', settings: { ...DEFAULT_SETTINGS, whitelist: ['bank.test'] } });
});

const gcs = (tab, opts) => sw.send({ type: 'GET_CONTENT_SETTINGS', host: 'ignored.test' }, tabSender(tab, opts));

test('GET_CONTENT_SETTINGS derives the host from the sender, not the message', async () => {
  const tab = sw.control.addTab({ url: 'https://www.youtube.com/' });
  const r = await gcs(tab);
  assert.equal(r.ok, true);
  assert.equal(r.detail.jsThrottleEnabled, true);
  assert.ok(r.detail.siteKillers.includes('ytd-comments#comments'));
});

test('an extension page in a tab (options) may ask about any host', async () => {
  const tab = sw.control.addTab({ url: 'chrome-extension://testextid/options/options.html' });
  const r = await sw.send({ type: 'GET_CONTENT_SETTINGS', host: 'bank.test' }, tabSender(tab));
  assert.equal(r.detail.jsThrottleEnabled, false); // bank.test is paused
});

test('a whitelisted top page turns every feature off, in sub-frames too', async () => {
  const tab = sw.control.addTab({ url: 'https://bank.test/' });
  const top = await gcs(tab);
  const frame = await gcs(tab, { frameId: 3, url: 'https://pay.widget.test/' });
  for (const d of [top.detail, frame.detail]) {
    assert.equal(d.jsThrottleEnabled, false);
    assert.equal(d.videoPauseEnabled, false);
    assert.deepEqual(d.siteKillers, []);
  }
});

test('most specific site-killer pattern wins (m.youtube.com)', async () => {
  const tab = sw.control.addTab({ url: 'https://m.youtube.com/' });
  const r = await gcs(tab);
  assert.ok(r.detail.siteKillers.includes('ytm-watch-next-results'));
  assert.ok(!r.detail.siteKillers.includes('ytd-comments#comments'));
});

test('GET_CONTENT_SETTINGS is rate limited per document', async () => {
  const tab = sw.control.addTab({ url: 'https://spam.test/' });
  const replies = [];
  for (let i = 0; i < 12; i++) replies.push(await gcs(tab, { documentId: 'same-doc' }));
  assert.equal(replies.filter(r => r.ok).length, 10);
  assert.equal((await gcs(tab, { documentId: 'new-doc' })).ok, true);
});

test('DISCARD_NOW skips active, pinned, audible, whitelisted, dirty and non-http tabs', async () => {
  for (const t of [...sw.control.tabs.values()]) sw.control.tabs.delete(t.id);
  const win = sw.control.addWindow({ id: 50, focused: true });
  const mk = (props) => sw.control.addTab({ windowId: win, ...props });
  const active = mk({ url: 'https://active.test/', active: true });
  const pinned = mk({ url: 'https://pinned.test/', pinned: true });
  const audible = mk({ url: 'https://music.test/', audible: true });
  const wl = mk({ url: 'https://bank.test/' });
  const internal = mk({ url: 'chrome://settings/' });
  const dirty = mk({ url: 'https://form.test/' });
  const plain = mk({ url: 'https://idle.test/' });
  await sw.send({ type: 'FORM_DIRTY' }, tabSender(dirty));
  await settle();
  const r = await sw.send({ type: 'DISCARD_NOW' });
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
  assert.equal(sw.control.tabs.get(plain.id).discarded, true);
  for (const t of [active, pinned, audible, wl, internal, dirty]) {
    assert.equal(sw.control.tabs.get(t.id).discarded, false, t.url);
  }
});

test('a new page load clears the unsaved-input flag', async () => {
  const win = [...sw.control.windows.keys()][0];
  const tab = sw.control.addTab({ windowId: win, url: 'https://typed.test/' });
  await sw.send({ type: 'FORM_DIRTY' }, tabSender(tab));
  await settle();
  sw.chrome.tabs.onUpdated.dispatch(tab.id, { status: 'loading' });
  await settle();
  await sw.send({ type: 'DISCARD_NOW' });
  assert.equal(sw.control.tabs.get(tab.id).discarded, true);
});

test('idle check only discards tabs idle past the threshold', async () => {
  const win = [...sw.control.windows.keys()][0];
  const fresh = sw.control.addTab({ windowId: win, url: 'https://fresh.test/', lastAccessed: Date.now() });
  const old = sw.control.addTab({ windowId: win, url: 'https://old.test/', lastAccessed: Date.now() - 60 * 60 * 1000 });
  sw.control.fireAlarm('potatofy-idle-check');
  await settle(900); // discard waits 750ms before measuring memory
  assert.equal(sw.control.tabs.get(old.id).discarded, true);
  assert.equal(sw.control.tabs.get(fresh.id).discarded, false);
});
