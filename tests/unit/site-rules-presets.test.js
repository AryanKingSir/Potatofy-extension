import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchingRuleHosts, effectiveSiteRule, resolveFeatures, isSitePaused, pausedHosts,
  isEmptySiteRule, SITE_OVERRIDE_KEYS,
} from '../../lib/site-rules.js';
import { PRESETS, PRESET_KEYS, applyPreset, detectPreset, suggestPreset } from '../../lib/presets.js';
import { DEFAULT_SETTINGS } from '../../lib/defaults.js';

const base = (siteRules) => ({ ...DEFAULT_SETTINGS, siteRules });

test('matchingRuleHosts walks from the least to the most specific rule', () => {
  const rules = { 'example.com': {}, 'a.example.com': {}, 'other.com': {} };
  assert.deepEqual(matchingRuleHosts('x.a.example.com', rules), ['example.com', 'a.example.com']);
  assert.deepEqual(matchingRuleHosts('WWW.Example.com', rules), ['example.com']);
  assert.deepEqual(matchingRuleHosts('notexample.com', rules), []);
  assert.deepEqual(matchingRuleHosts('', rules), []);
});

test('a pause on a parent domain covers subdomains, even with a child rule', () => {
  const s = base({ 'example.com': { paused: true }, 'sub.example.com': { overrides: { jsThrottleEnabled: true } } });
  assert.equal(isSitePaused('sub.example.com', s), true);
  assert.equal(isSitePaused('example.org', s), false);
});

test('the most specific override wins', () => {
  const rules = {
    'example.com': { overrides: { animationKillEnabled: false, videoPauseEnabled: false } },
    'sub.example.com': { overrides: { animationKillEnabled: true } },
  };
  const eff = effectiveSiteRule('sub.example.com', rules);
  assert.deepEqual(eff.overrides, { animationKillEnabled: true, videoPauseEnabled: false });
});

test('resolveFeatures: global values when no rule matches', () => {
  const r = resolveFeatures('news.test', 'news.test', base({}));
  for (const k of SITE_OVERRIDE_KEYS) assert.equal(r[k], !!DEFAULT_SETTINGS[k], k);
});

test('resolveFeatures: paused top page or paused frame turns everything off', () => {
  const s = base({ 'bank.test': { paused: true }, 'pay.test': { paused: true } });
  for (const [frame, top] of [['bank.test', 'bank.test'], ['ads.test', 'bank.test'], ['pay.test', 'shop.test']]) {
    const r = resolveFeatures(frame, top, s);
    assert.ok(SITE_OVERRIDE_KEYS.every(k => r[k] === false), `${frame} in ${top}`);
  }
});

test('resolveFeatures: top-page override beats the frame\'s own, which beats global', () => {
  const s = base({
    'video.test': { overrides: { videoPauseEnabled: false, jsThrottleEnabled: false } },
    'player.test': { overrides: { videoPauseEnabled: true, animationKillEnabled: false } },
  });
  const r = resolveFeatures('player.test', 'video.test', s);
  assert.equal(r.videoPauseEnabled, false);   // top wins
  assert.equal(r.jsThrottleEnabled, false);   // top only
  assert.equal(r.animationKillEnabled, false); // frame's own
  assert.equal(r.imageLazyEnabled, true);     // global
});

test('resolveFeatures: an override can switch on a feature that is globally off', () => {
  const s = { ...base({ 'heavy.test': { overrides: { thirdPartyScriptBlockEnabled: true } } }) };
  assert.equal(s.thirdPartyScriptBlockEnabled, false);
  assert.equal(resolveFeatures('heavy.test', 'heavy.test', s).thirdPartyScriptBlockEnabled, true);
});

test('pausedHosts and isEmptySiteRule', () => {
  assert.deepEqual(pausedHosts(base({ 'a.test': { paused: true }, 'b.test': { jsBlocked: true } })), ['a.test']);
  assert.equal(isEmptySiteRule({}), true);
  assert.equal(isEmptySiteRule({ overrides: {} }), true);
  assert.equal(isEmptySiteRule({ overrides: { blockingEnabled: false } }), false);
  assert.equal(isEmptySiteRule({ imagesBlocked: true }), false);
});

test('DEFAULT_SETTINGS is exactly the Balanced preset', () => {
  assert.equal(detectPreset(DEFAULT_SETTINGS), 'balanced');
});

test('presets round-trip through detectPreset, and any change is custom', () => {
  for (const name of ['light', 'balanced', 'max']) {
    const s = applyPreset(DEFAULT_SETTINGS, name);
    assert.equal(detectPreset(s), name);
    assert.equal(detectPreset({ ...s, prefetchStripEnabled: !s.prefetchStripEnabled }), 'custom');
  }
});

test('presets define every preset key and are ordered light < balanced < max', () => {
  for (const p of Object.values(PRESETS)) for (const k of PRESET_KEYS) assert.ok(k in p, k);
  const on = (p) => PRESET_KEYS.filter(k => p[k] === true).length;
  assert.ok(on(PRESETS.light) < on(PRESETS.balanced));
  assert.ok(on(PRESETS.balanced) < on(PRESETS.max));
  assert.equal(PRESETS.max.thirdPartyScriptBlockEnabled, true);
});

test('suggestPreset by device RAM', () => {
  assert.equal(suggestPreset(2048), 'max');
  assert.equal(suggestPreset(3790), 'max');      // "4 GB" Pi
  assert.equal(suggestPreset(7800), 'balanced'); // "8 GB"
  assert.equal(suggestPreset(16000), 'light');
  assert.equal(suggestPreset(null), 'balanced');
});
