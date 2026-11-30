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

test('install opens the welcome page; Done applies the chosen preset and closes it', async () => {
  let page = ext.context.pages().find(p => p.url().includes('/onboarding/onboarding.html?mode=install'));
  if (!page) page = await ext.context.waitForEvent('page', { predicate: p => p.url().includes('/onboarding/') });
  await page.waitForSelector('.choice input');
  const before = (await ext.worker.evaluate(() => chrome.storage.local.get('settings'))).settings;
  // Background tab: select and click without Playwright's animation-frame checks.
  await page.locator('.choice input[value=light]').check({ force: true });
  const closed = page.waitForEvent('close');
  await page.locator('#done-btn').dispatchEvent('click');
  await closed;
  const { settings, privacyAccepted } = await ext.worker.evaluate(() => chrome.storage.local.get(['settings', 'privacyAccepted']));
  assert.equal(settings.idleThresholdMinutes, 15, 'Light applied');
  assert.equal(privacyAccepted, true);
  // Put the install-time preset back for the tests below.
  const r = await sendFromExtensionPage(ext, { type: 'UPDATE_SETTINGS', settings: { ...before, siteRules: undefined } });
  assert.equal(r.ok, true);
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

async function updateSettings(patch) {
  const { settings } = await sendFromExtensionPage(ext, { type: 'GET_SETTINGS' });
  const r = await sendFromExtensionPage(ext, { type: 'UPDATE_SETTINGS', settings: { ...settings, siteRules: undefined, ...patch } });
  assert.equal(r.ok, true);
  assert.notEqual(r.rulesOk, false, 'Chrome rejected a generated DNR rule');
}

async function load(host, path) {
  const page = await ext.context.newPage();
  await page.goto(srv.url(host, path));
  await page.waitForLoadState('load');
  await page.waitForTimeout(300);
  await page.close();
}

test('tracker lists off for one site: trackers inside its cross-origin iframes load, elsewhere they stay blocked', async () => {
  const r = await sendFromExtensionPage(ext, { type: 'SET_SITE_RULE', host: 'framer.test', rule: { overrides: { blockingEnabled: false } } });
  assert.equal(r.ok, true);
  let m = srv.mark();
  await load('framer.test', '/frame-host.html');
  assert.ok(srv.sawSince(m, 'widget.test', '/tracker.html'), 'iframe loaded');
  assert.ok(srv.sawSince(m, 'doubleclick.net', '/ad.js'), 'tracker allowed under framer.test');
  m = srv.mark();
  await load('other.test', '/frame-host.html');
  assert.ok(srv.sawSince(m, 'widget.test', '/tracker.html'), 'iframe loaded');
  assert.equal(srv.sawSince(m, 'doubleclick.net', '/ad.js'), false, 'tracker still blocked elsewhere');
});

test('3rd-party script block: on globally, off for one site', async () => {
  await updateSettings({ thirdPartyScriptBlockEnabled: true });
  try {
    const r = await sendFromExtensionPage(ext, { type: 'SET_SITE_RULE', host: 'pay.test', rule: { overrides: { thirdPartyScriptBlockEnabled: false } } });
    assert.equal(r.ok, true);
    let m = srv.mark();
    await load('shop2.test', '/third-party.html');
    assert.equal(srv.sawSince(m, 'cdnlib.test'), false, 'blocked on a normal site');
    m = srv.mark();
    await load('pay.test', '/third-party.html');
    assert.ok(srv.sawSince(m, 'cdnlib.test', '/lib.js'), 'allowed on the overridden site');
  } finally {
    await updateSettings({ thirdPartyScriptBlockEnabled: false });
  }
});

test('3rd-party script block: off globally, forced on for one site', async () => {
  const r = await sendFromExtensionPage(ext, { type: 'SET_SITE_RULE', host: 'strict.test', rule: { overrides: { thirdPartyScriptBlockEnabled: true } } });
  assert.equal(r.ok, true);
  let m = srv.mark();
  await load('strict.test', '/third-party.html');
  assert.equal(srv.sawSince(m, 'cdnlib.test'), false, 'blocked on the forced-on site');
  m = srv.mark();
  await load('relaxed.test', '/third-party.html');
  assert.ok(srv.sawSince(m, 'cdnlib.test', '/lib.js'), 'allowed elsewhere');
});

const optionsUrl = () => `chrome-extension://${ext.extensionId}/options/options.html`;
const storedSettings = async () => (await ext.worker.evaluate(() => chrome.storage.local.get('settings'))).settings;

// Opens the popup page, then makes `pageUrl`'s tab the active one. The popup
// keeps running in its background tab and follows the switch (onActivated),
// so it shows that site — as the real action popup would.
async function popupFor(host, path = '/blank.html') {
  const site = await ext.context.newPage();
  await site.goto(srv.url(host, path));
  const popup = await ext.context.newPage();
  await popup.goto(ext.popupUrl);
  await popup.evaluate(() => chrome.storage.local.set({ privacyAccepted: true }));
  await popup.reload();
  // Wait for the first render: the popup starts listening for tab switches in
  // the same step, so a switch made earlier would be missed (seen on CI).
  await popup.waitForFunction(() => document.getElementById('current-hostname').textContent !== '—');
  await popup.evaluate(async (url) => {
    const [t] = await chrome.tabs.query({ url: url + '*' });
    await chrome.tabs.update(t.id, { active: true });
  }, srv.url(host, '/'));
  await popup.waitForFunction((h) => document.getElementById('current-hostname').textContent === h, host);
  return { site, popup, close: async () => { await popup.close(); await site.close(); } };
}

test('the built-in diagnostics suite passes (options page, dev build)', async () => {
  const page = await ext.context.newPage();
  await page.goto(optionsUrl());
  const report = await page.evaluate(() => window.__potatofyTests.run());
  const failures = report.results.filter(x => !x.ok).map(x => `${x.suite} › ${x.name}: ${x.error}`);
  assert.deepEqual(failures, []);
  assert.ok(report.total > 30, `ran ${report.total} diagnostics`);
  await page.close();
});

test('options: toggling a feature persists it', async () => {
  const page = await ext.context.newPage();
  await page.goto(optionsUrl());
  const before = (await storedSettings()).animationKillEnabled;
  await page.locator('label.sw-wrap:has(#feature-animationKillEnabled)').click();
  assert.ok(await waitFor(async () => (await storedSettings()).animationKillEnabled === !before), 'setting persisted');
  await page.locator('label.sw-wrap:has(#feature-animationKillEnabled)').click();
  assert.ok(await waitFor(async () => (await storedSettings()).animationKillEnabled === before), 'toggled back');
  await page.close();
});

test('options: adding a site and switching one feature off for it saves a site rule', async () => {
  const page = await ext.context.newPage();
  await page.goto(optionsUrl());
  await page.fill('#site-add-input', 'https://www.Video.test/watch?v=1');
  await page.click('#site-add button');
  await page.locator('.site-rule-row', { hasText: 'Pause videos in hidden tabs' }).locator('label[data-value=off]').click();
  assert.ok(await waitFor(async () => {
    const r = (await storedSettings()).siteRules['video.test'];
    return r && r.overrides && r.overrides.videoPauseEnabled === false;
  }), 'site rule stored');
  await page.close();
});

test('options: settings round-trip through a backup file', async () => {
  const page = await ext.context.newPage();
  await page.goto(optionsUrl());
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  const file = await download.path();
  const { readFile } = await import('node:fs/promises');
  const exported = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(exported.settings.schemaVersion, 2);
  // Change something, then restore from the file.
  await updateSettings({ prefetchStripEnabled: !exported.settings.prefetchStripEnabled });
  await page.setInputFiles('#import-input', file);
  assert.ok(await waitFor(async () => (await storedSettings()).prefetchStripEnabled === exported.settings.prefetchStripEnabled));
  await page.close();
});

test('options: the history chart and its table show stored daily stats', async () => {
  await ext.worker.evaluate(async () => {
    const d = new Date(); d.setDate(d.getDate() - 2);
    const { statsDaily } = await chrome.storage.local.get('statsDaily');
    await chrome.storage.local.set({ statsDaily: { ...(statsDaily || {}), [d.toLocaleDateString('en-CA')]: { blockedRequests: 120, tabsDiscarded: 2 } } });
  });
  const page = await ext.context.newPage();
  await page.goto(optionsUrl());
  await page.waitForSelector('.history-bars');
  assert.equal(await page.locator('.history-col').count(), 30);
  const rows = await page.locator('.history-table tbody tr').allTextContents();
  assert.ok(rows.some(r => r.includes('120')), rows.join(' | '));
  await page.close();
});

test('popup: shows the site, its page counts, and pauses it', async () => {
  const { popup, close } = await popupFor('news2.test', '/tracker.html');
  assert.equal(await popup.textContent('#site-status'), 'Active');
  assert.ok(await waitFor(async () => /request.* blocked/.test(await popup.textContent('#page-counts'))), 'page counts shown');
  await popup.locator('#pause-btn').dispatchEvent('click'); // background tab: see the preset test
  assert.ok(await waitFor(async () => (await storedSettings()).siteRules['news2.test']?.paused === true), 'paused');
  assert.ok(await waitFor(async () => (await popup.textContent('#site-status')) === 'Paused'));
  await popup.locator('#pause-btn').dispatchEvent('click'); // background tab: see the preset test
  assert.ok(await waitFor(async () => !(await storedSettings()).siteRules['news2.test']), 'resumed');
  await close();
});

test('popup: choosing a preset applies it', async () => {
  const { popup, close } = await popupFor('preset.test');
  // The popup sits in a background tab (see popupFor), where Playwright's
  // click stability check never completes (no animation frames), so select the
  // radio directly.
  await popup.locator('#preset-control input[value=light]').check({ force: true });
  assert.ok(await waitFor(async () => (await storedSettings()).idleThresholdMinutes === 15), 'Light applied');
  assert.equal(await popup.textContent('#preset-name'), 'Light preset');
  await popup.locator('#preset-control input[value=balanced]').check({ force: true });
  assert.ok(await waitFor(async () => (await storedSettings()).idleThresholdMinutes === 5), 'Balanced applied');
  await close();
});

test('a background (hidden) tab has its interval paused', async (t) => {
  const page = await ext.context.newPage();
  await page.goto(srv.url('bg.test', '/timer.html'));
  await page.waitForTimeout(600);
  // Open the next tab through Chrome itself, in the SAME window: Playwright's
  // newPage() makes a separate window, where no tab is ever in the background.
  const frontUrl = srv.url('front.test', '/blank.html');
  const otherPage = ext.context.waitForEvent('page', { predicate: p => p.url().startsWith(frontUrl) });
  await ext.worker.evaluate(async ({ timerUrl, frontUrl }) => {
    const [timerTab] = await chrome.tabs.query({ url: timerUrl });
    await chrome.tabs.create({ windowId: timerTab.windowId, url: frontUrl, active: true });
  }, { timerUrl: page.url(), frontUrl });
  const other = await otherPage;
  const hidden = await waitFor(() => page.evaluate(() => document.visibilityState === 'hidden'), 3000);
  if (!hidden) {
    // Playwright keeps every page it controls 'visible' (focus emulation), so
    // this can't run under it; the throttle logic is covered by
    // tests/unit/main-throttle.test.js. Kept for manual runs in other drivers.
    t.skip('Playwright reports every page as visible; covered by tests/unit/main-throttle.test.js');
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
