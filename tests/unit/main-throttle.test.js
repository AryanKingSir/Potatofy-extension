import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPageScript } from '../helpers/page-env.js';

const load = () => loadPageScript('main-throttle.js');
const on = (e) => e.post({ jsThrottleEnabled: true, exempt: false });
const off = (e) => e.post({ jsThrottleEnabled: false, exempt: false });

test('#12 an interval created before the settings message is paused once hidden', () => {
  const e = load();
  let runs = 0;
  e.window.setInterval(() => runs++, 1000);
  on(e);
  e.setHidden(true);
  e.advance(30_000);
  assert.equal(runs, 0);
});

test('a visible-created interval pauses while hidden and resumes after', () => {
  const e = load();
  on(e);
  let runs = 0;
  e.window.setInterval(() => runs++, 1000);
  e.setHidden(true);
  e.advance(10_000);
  assert.equal(runs, 0);
  e.setHidden(false);
  e.advance(3000);
  assert.equal(runs, 3);
});

test('hidden tabs still run due work once a minute', () => {
  const e = load();
  on(e);
  e.setHidden(true);
  let t = 0, i = 0;
  e.window.setTimeout(() => t++, 5000);
  e.window.setInterval(() => i++, 1000);
  e.advance(59_000);
  assert.equal(t, 0);
  e.advance(1000);
  assert.equal(t, 1, 'timeout ran on the minute tick');
  assert.equal(i, 1, 'interval ran at most once per tick');
});

test('queued timeouts drain with their remaining delay when the tab is shown', () => {
  const e = load();
  on(e);
  e.setHidden(true);
  let ran = false;
  e.window.setTimeout(() => { ran = true; }, 10_000);
  e.advance(4000);
  e.setHidden(false);
  e.advance(5000);
  assert.equal(ran, false, 'not fast-forwarded');
  e.advance(1000);
  assert.equal(ran, true);
});

test('clearTimeout cancels a queued (synthetic) timeout, even as a string id', () => {
  const e = load();
  on(e);
  e.setHidden(true);
  let ran = false;
  const id = e.window.setTimeout(() => { ran = true; }, 0);
  e.window.clearTimeout(String(id));
  e.setHidden(false);
  e.advance(1000);
  assert.equal(ran, false);
});

test('#4 cancelIdleCallback(String(id)) cancels a queued idle callback', () => {
  const e = load();
  on(e);
  e.setHidden(true);
  let ran = false;
  const id = e.window.requestIdleCallback(() => { ran = true; });
  e.window.cancelIdleCallback(String(id));
  e.setHidden(false);
  e.advance(1000);
  assert.equal(ran, false);
});

test('throttle off: native cadence, overrides released', () => {
  const e = load();
  let runs = 0;
  const id = e.window.setInterval(() => runs++, 1000);
  off(e);
  e.setHidden(true);
  e.advance(5000);
  assert.equal(runs, 5);
  e.window.clearInterval(id);
  e.advance(5000);
  assert.equal(runs, 5);
  assert.equal(e.window.setInterval, e.native.setInterval);
  assert.equal(e.window.clearInterval, e.native.clearInterval);
  assert.equal(e.window.setTimeout, e.native.setTimeout);
});

test('#17 a captured shadow setInterval never resurrects a natively cleared interval', () => {
  const e = load();
  on(e);
  const capturedSI = e.window.setInterval;
  off(e);
  let runs = 0;
  const id = capturedSI(() => runs++, 1000);
  e.advance(2000);
  e.window.clearInterval(id);
  on(e);
  e.setHidden(true);
  e.setHidden(false);
  const before = runs;
  e.advance(5000);
  assert.equal(runs, before);
});

test('an audible (exempt) tab is not throttled', () => {
  const e = load();
  e.post({ jsThrottleEnabled: true, exempt: true });
  e.setHidden(true);
  let runs = 0;
  e.window.setInterval(() => runs++, 1000);
  e.advance(3000);
  assert.equal(runs, 3);
});

test('shadowed functions look native', () => {
  const e = load();
  on(e);
  e.setHidden(true);
  for (const name of ['setTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame']) {
    const fn = e.window[name];
    assert.equal(fn.name, name);
    assert.equal(fn.length, 1);
    assert.equal(String(fn), `function ${name}() { [native code] }`);
  }
});
