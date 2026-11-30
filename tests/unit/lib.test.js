import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes, formatMs, normalizeHost } from '../../lib/formatters.js';
import { computeSavings, median, STATS_WEIGHTS, EMPTY_COUNTERS } from '../../lib/stats-weights.js';
import { DEFAULT_SETTINGS, ALLOWED_THRESHOLDS, ALLOWED_PRESSURE_MB } from '../../lib/defaults.js';

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1048550), '1.0 MB');
  assert.equal(formatBytes(3 * 1024 ** 3), '3.00 GB');
  assert.equal(formatBytes(NaN), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes('2048'), '2.0 KB');
});

test('formatMs', () => {
  assert.equal(formatMs(0), '0 ms');
  assert.equal(formatMs(999.4), '999 ms');
  assert.equal(formatMs(999.5), '1.0 s');
  assert.equal(formatMs(90_000), '1.5 min');
  assert.equal(formatMs(undefined), '0 ms');
});

test('normalizeHost', () => {
  assert.equal(normalizeHost(' WWW.Example.COM '), 'example.com');
  assert.equal(normalizeHost('www2.example.com'), 'www2.example.com');
  assert.equal(normalizeHost(null), '');
});

test('median ignores non-finite values', () => {
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([1, null, 'x', 3]), 2);
});

test('computeSavings: heuristic only', () => {
  const s = computeSavings({ ...EMPTY_COUNTERS, blockedRequests: 10, tabsDiscarded: 2 });
  assert.equal(s.ramBytes, 10 * STATS_WEIGHTS.request.ramBytes + 2 * STATS_WEIGHTS.tabDiscard.ramBytes);
  assert.equal(s.breakdown.real.ramBytes, 0);
  assert.equal(s.bwBytes, 10 * STATS_WEIGHTS.request.bwBytes);
});

test('computeSavings: real measurement replaces the tab-discard heuristic', () => {
  const real = 10 * 1024 ** 2;
  const one = computeSavings({ ...EMPTY_COUNTERS, tabsDiscarded: 1, realRamFreed: real });
  assert.equal(one.ramBytes, real);
  const many = computeSavings({ ...EMPTY_COUNTERS, tabsDiscarded: 3, realRamFreed: real });
  assert.equal(many.ramBytes, 3 * STATS_WEIGHTS.tabDiscard.ramBytes);
  assert.equal(many.breakdown.real.ramBytes + many.breakdown.estimated.ramBytes, many.ramBytes);
});

test('computeSavings: calibration overrides bandwidth weights, null falls back', () => {
  const s = computeSavings({ ...EMPTY_COUNTERS, blockedRequests: 2, blockedFonts: 1 }, { trackers: 1000, fonts: null });
  assert.equal(s.bwBytes, 2 * 1000 + STATS_WEIGHTS.font.bwBytes);
});

test('defaults are within their allowed ranges', () => {
  assert.ok(ALLOWED_THRESHOLDS.includes(DEFAULT_SETTINGS.idleThresholdMinutes));
  assert.ok(ALLOWED_PRESSURE_MB.includes(DEFAULT_SETTINGS.memoryPressureThresholdMB));
});
