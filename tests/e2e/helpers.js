// Launches Chromium with the unpacked extension and a local fixture server.
// --host-resolver-rules maps every hostname to 127.0.0.1, so a page on
// http://site.test:PORT/ can request http://doubleclick.net:PORT/ad.js and the
// fixture server records whether that request ever arrived (i.e. whether DNR
// let it through).

import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ROOT } from '../helpers/chrome-mock.js';

const PAGES = {
  '/tracker.html': (port) => `<!doctype html><title>t</title>
    <script src="http://doubleclick.net:${port}/ad.js"></script>
    <script src="/first-party.js"></script>`,
  '/timer.html': () => `<!doctype html><title>timer</title>
    <script>window.ticks = 0; setInterval(() => { window.ticks++; }, 200);</script>`,
  '/blank.html': () => '<!doctype html><title>blank</title>',
  // A tracker loaded from inside a cross-origin iframe: its initiator is the
  // iframe, so only topDomains rules see which site the user is on.
  '/frame-host.html': (port) => `<!doctype html><title>frame host</title>
    <iframe src="http://widget.test:${port}/tracker.html"></iframe>`,
  // A 3rd-party script that is NOT on any tracker list.
  '/third-party.html': (port) => `<!doctype html><title>3p</title>
    <script src="http://cdnlib.test:${port}/lib.js"></script>`,
};

export async function startFixtureServer() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    hits.push({ host, path: req.url.split('?')[0] });
    const page = PAGES[req.url.split('?')[0]];
    if (page) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page(server.address().port));
    } else if (req.url.endsWith('.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end('/* ok */');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    hits,
    url: (host, p) => `http://${host}:${server.address().port}${p}`,
    sawRequest: (host, p) => hits.some(h => h.host === host && h.path === p),
    // Requests after a mark (so one test's hits don't satisfy another's check).
    mark: () => hits.length,
    sawSince: (mark, host, p) => hits.slice(mark).some(h => h.host === host && (!p || h.path === p)),
    close: () => new Promise(r => server.close(r)),
  };
}

export async function launchWithExtension() {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'potatofy-e2e-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium', // full Chromium (new headless) — the headless shell can't load extensions
    headless: !process.env.HEADED,
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      '--host-resolver-rules=MAP * 127.0.0.1',
    ],
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  // Let onInstalled → bootstrap (rules sync, defaults) finish.
  await worker.evaluate(async () => {
    for (let i = 0; i < 50; i++) {
      const { settings } = await chrome.storage.local.get('settings');
      if (settings) return;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('bootstrap never stored settings');
  });
  return {
    context,
    worker,
    extensionId,
    popupUrl: `chrome-extension://${extensionId}/popup/popup.html`,
    async close() {
      await context.close();
      await rm(userDataDir, { recursive: true, force: true });
    },
  };
}

// Sends a runtime message from an extension page (sender.tab undefined, like the popup).
export async function sendFromExtensionPage(ext, msg) {
  const page = await ext.context.newPage();
  await page.goto(`chrome-extension://${ext.extensionId}/popup/popup.html`);
  const reply = await page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  await page.close();
  return reply;
}
