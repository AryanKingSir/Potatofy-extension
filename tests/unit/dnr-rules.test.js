// The dynamic-rule builder (sw/dnr.js) as a pure function of the settings.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createChrome } from '../helpers/chrome-mock.js';
import { DEFAULT_SETTINGS } from '../../lib/defaults.js';
import { resolveFeatures } from '../../lib/site-rules.js';

let dnr;
before(async () => {
  globalThis.chrome = createChrome().chrome; // modules read chrome lazily
  dnr = await import('../../sw/dnr.js');
});

const S = (patch = {}, siteRules = {}) => ({ ...DEFAULT_SETTINGS, ...patch, siteRules });
const byId = (rules) => Object.fromEntries(rules.map(r => [r.id, r]));

// DNR domain matching: a listed domain matches itself and its subdomains, and
// an excluded match always wins.
const domainMatch = (host, list) => list.some(d => host === d || host.endsWith('.' + d));
const fragmentMatches = (host, f) =>
  (!f.topDomains || domainMatch(host, f.topDomains)) &&
  !(f.excludedTopDomains && domainMatch(host, f.excludedTopDomains));

test('defaults (Balanced): no managed dynamic rules', () => {
  assert.deepEqual(dnr.buildManagedRules(S()), []);
  assert.equal(dnr.staticRulesetsNeeded(S()), true);
});

test('paused sites become three list rules (IPs skipped)', () => {
  const r = byId(dnr.buildManagedRules(S({}, {
    'b.test': { paused: true }, 'a.test': { paused: true }, '192.168.1.5': { paused: true }, 'c.test': { jsBlocked: true },
  })));
  assert.deepEqual(r[10000].condition.topDomains, ['a.test', 'b.test']);
  assert.equal(r[10000].priority, 100);
  assert.deepEqual(r[10001].condition.initiatorDomains, ['a.test', 'b.test']);
  assert.equal(r[10002].action.type, 'allowAllRequests');
  assert.deepEqual(r[10002].condition.requestDomains, ['a.test', 'b.test']);
});

test('3rd-party block on globally, off for one site → excludedTopDomains', () => {
  const rules = dnr.buildManagedRules(S({ thirdPartyScriptBlockEnabled: true },
    { 'pay.test': { overrides: { thirdPartyScriptBlockEnabled: false } } }));
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, 20000);
  assert.equal(rules[0].priority, 50);
  assert.deepEqual(rules[0].condition, { excludedTopDomains: ['pay.test'], resourceTypes: ['script'], domainType: 'thirdParty' });
});

test('3rd-party block off globally, on for one site → topDomains', () => {
  const rules = dnr.buildManagedRules(S({}, { 'heavy.test': { overrides: { foregroundPotatoEnabled: true } } }));
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, 20010);
  assert.deepEqual(rules[0].condition.topDomains, ['heavy.test']);
  assert.deepEqual(rules[0].condition.resourceTypes, ['image']);
});

test('tracker lists off for one site → allow above the lists, below 3rd-party blocks', () => {
  const rules = dnr.buildManagedRules(S({ thirdPartyScriptBlockEnabled: true },
    { 'news.test': { overrides: { blockingEnabled: false } } }));
  const allow = rules.find(r => r.id === 10010);
  assert.equal(allow.action.type, 'allow');
  assert.deepEqual(allow.condition.topDomains, ['news.test']);
  assert.ok(allow.priority > 10 && allow.priority < 50, 'beats tracker blocks, not 3rd-party blocks');
  assert.ok(rules.some(r => r.id === 20000), '3rd-party block still applies there');
});

test('blocking off globally but forced on for one site keeps the lists and exempts everywhere else', () => {
  const s = S({ blockingEnabled: false }, { 'kid.test': { overrides: { blockingEnabled: true } } });
  assert.equal(dnr.staticRulesetsNeeded(s), true);
  const allow = dnr.buildManagedRules(s).find(r => r.id === 10010);
  assert.deepEqual(allow.condition.excludedTopDomains, ['kid.test']);
  assert.equal(allow.condition.topDomains, undefined);
  assert.equal(dnr.staticRulesetsNeeded(S({ blockingEnabled: false })), false);
  assert.deepEqual(dnr.buildManagedRules(S({ blockingEnabled: false })), []);
});

test('nested rules get one fragment per nesting level', () => {
  const ov = new Map([['a.test', true], ['x.a.test', false], ['y.x.a.test', true]]);
  assert.deepEqual(dnr.featureRegion(false, ov), [
    { topDomains: ['a.test'], excludedTopDomains: ['x.a.test'] },
    { topDomains: ['y.x.a.test'] },
  ]);
  const ov2 = new Map([['example.test', false], ['sub.example.test', true]]);
  assert.deepEqual(dnr.featureRegion(true, ov2), [
    { excludedTopDomains: ['example.test'] },
    { topDomains: ['sub.example.test'] },
  ]);
});

test('featureRegion agrees with resolveFeatures on random nested rule sets', () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const labels = ['a', 'b', 'c'];
  const randomHost = (depth) => Array.from({ length: depth }, () => labels[rand(3)]).join('.') + '.test';
  for (let trial = 0; trial < 300; trial++) {
    const globalOn = rand(2) === 1;
    const siteRules = {};
    for (let i = 0; i < 1 + rand(6); i++) {
      siteRules[randomHost(1 + rand(3))] = { overrides: { thirdPartyScriptBlockEnabled: rand(2) === 1 } };
    }
    const s = S({ thirdPartyScriptBlockEnabled: globalOn }, siteRules);
    const frags = dnr.buildManagedRules(s).filter(r => r.id >= 20000 && r.id < 20010).map(r => r.condition);
    for (let probe = 0; probe < 25; probe++) {
      const host = randomHost(1 + rand(4));
      const expected = resolveFeatures(host, host, s).thirdPartyScriptBlockEnabled;
      const actual = frags.some(f => fragmentMatches(host, f));
      assert.equal(actual, expected, `${host} in ${JSON.stringify({ globalOn, siteRules })}`);
    }
  }
});

test('ids are unique and all inside the managed ranges', () => {
  const s = S({ thirdPartyScriptBlockEnabled: true, foregroundPotatoEnabled: false, blockingEnabled: true }, {
    'p.test': { paused: true },
    'a.test': { overrides: { blockingEnabled: false, foregroundPotatoEnabled: true, thirdPartyScriptBlockEnabled: false } },
    'x.a.test': { overrides: { blockingEnabled: true, thirdPartyScriptBlockEnabled: true } },
  });
  const rules = dnr.buildManagedRules(s);
  const ids = rules.map(r => r.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(dnr.inManagedRange(id), String(id));
  assert.ok(!dnr.inManagedRange(30000), 'boost range is not managed');
});

test('classifyMatch counts the new 3rd-party id ranges and ignores allows', () => {
  assert.equal(dnr.classifyMatch({ ruleId: 20003, rulesetId: '_dynamic' }), 'thirdPartyScriptsBlocked');
  assert.equal(dnr.classifyMatch({ ruleId: 20011, rulesetId: '_dynamic' }), 'thirdPartyImagesBlocked');
  assert.equal(dnr.classifyMatch({ ruleId: 10010, rulesetId: '_dynamic' }), null);
  assert.equal(dnr.classifyMatch({ ruleId: 10000, rulesetId: '_dynamic' }), null);
});
