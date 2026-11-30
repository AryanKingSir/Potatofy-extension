import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchWithExtension, startFixtureServer, sendFromExtensionPage } from './helpers.js';

let ext, srv;
before(async () => {
  srv = await startFixtureServer();
  ext = await launchWithExtension();
});
after(async () => {
  await ext?.close();
  await srv?.close();
});

const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 100)); }
  return false;
};

test('service worker installs with default settings and rulesets enabled', async () => {
  const state = await ext.worker.evaluate(async () => ({
    settings: (await chrome.storage.local.get('settings')).settings,
    rulesets: await chrome.declarativeNetRequest.getEnabledRulesets(),
  }));
  assert.equal(state.settings.blockingEnabled, true);
  assert.ok(state.rulesets.includes('static-blocking-rules'));
});

test('a listed tracker is blocked while first-party scripts load', async () => {
  const page = await ext.context.newPage();
  await page.goto(srv.url('news.test', '/tracker.html'));
  assert.ok(await waitFor(() => srv.sawRequest('news.test', '/first-party.js')), 'first-party script loaded');
  assert.equal(srv.sawRequest('doubleclick.net', '/ad.js'), false, 'tracker request never reached the server');
  await page.close();
});

test('whitelisting a site lets its trackers through', async () => {
  const reply = await sendFromExtensionPage(ext, { type: 'GET_SETTINGS' });
  const settings = { ...reply.settings, whitelist: ['shop.test'] };
  delete settings.potatoSites;
  const r = await sendFromExtensionPage(ext, { type: 'UPDATE_SETTINGS', settings });
  assert.equal(r.ok, true);
  const page = await ext.context.newPage();
  await page.goto(srv.url('shop.test', '/tracker.html'));
  assert.ok(await waitFor(() => srv.sawRequest('doubleclick.net', '/ad.js')), 'tracker allowed on whitelisted site');
  await page.close();
});

test('pausing a site through SET_SITE_RULE lets its trackers through', async () => {
  const r = await sendFromExtensionPage(ext, { type: 'SET_SITE_RULE', host: 'paused.test', rule: { paused: true } });
  assert.equal(r.ok, true);
  const page = await ext.context.newPage();
  const before = srv.hits.length;
  await page.goto(srv.url('paused.test', '/tracker.html'));
  assert.ok(await waitFor(() => srv.hits.slice(before).some(h => h.host === 'doubleclick.net')), 'tracker allowed on paused site');
  await page.close();
});

test('the built-in diagnostics suite passes in the real popup', async () => {
  const page = await ext.context.newPage();
  await page.goto(ext.popupUrl);
  if (await page.locator('#privacy-modal').isVisible()) {
    await page.locator('#privacy-accept-check').check();
    await page.locator('#privacy-accept-btn').click();
  }
  const report = await page.evaluate(() => window.__potatofyTests.run());
  const failures = report.results.filter(x => !x.ok).map(x => `${x.suite} › ${x.name}: ${x.error}`);
  assert.deepEqual(failures, []);
  assert.ok(report.total > 30, `ran ${report.total} diagnostics`);
  await page.close();
});

test('popup: accepting privacy and toggling a feature persists it', async () => {
  const page = await ext.context.newPage();
  await page.goto(ext.popupUrl);
  if (await page.locator('#privacy-modal').isVisible()) {
    await page.locator('#privacy-accept-check').check();
    await page.locator('#privacy-accept-btn').click();
  }
  const toggle = page.locator('#toggle-animation');
  const before = await toggle.isChecked();
  // The checkbox is visually replaced by a styled switch; click its label.
  await page.locator('label:has(#toggle-animation)').click();
  assert.ok(await waitFor(async () => {
    const { settings } = await ext.worker.evaluate(() => chrome.storage.local.get('settings'));
    return settings.animationKillEnabled === !before;
  }), 'setting persisted');
  await page.close();
});

test('a background (hidden) tab has its interval paused', async (t) => {
  const page = await ext.context.newPage();
  await page.goto(srv.url('bg.test', '/timer.html'));
  await page.waitForTimeout(600);
  const other = await ext.context.newPage();
  await other.goto(srv.url('front.test', '/blank.html'));
  await other.bringToFront();
  const hidden = await waitFor(() => page.evaluate(() => document.visibilityState === 'hidden'), 3000);
  if (!hidden) {
    t.skip('this Chromium build keeps background tabs visible; covered by tests/unit/main-throttle.test.js');
    await other.close(); await page.close();
    return;
  }
  const before = await page.evaluate(() => window.ticks);
  await new Promise(r => setTimeout(r, 2000));
  const after = await page.evaluate(() => window.ticks);
  assert.equal(after, before, `interval kept firing while hidden (${before} → ${after})`);
  await other.close();
  await page.close();
});

test('page timers keep running in a visible tab (throttle only applies when hidden)', async () => {
  const page = await ext.context.newPage();
  await page.goto(srv.url('timer.test', '/timer.html'));
  await page.waitForTimeout(1200);
  const ticks = await page.evaluate(() => window.ticks);
  assert.ok(ticks >= 3, `ticks=${ticks}`);
  await page.close();
});
