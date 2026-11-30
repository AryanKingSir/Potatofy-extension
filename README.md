# Potatofy

A Chromium MV3 extension that aggressively trims memory, GPU, and network overhead so a Raspberry Pi (or any low-spec box) can browse the modern web without melting.

**Website:** [aryankingsir.github.io/Potatofy-extension](https://aryankingsir.github.io/Potatofy-extension/) · **License:** GPLv3

---

## Why it exists

Measured on a Raspberry Pi 5 (4 cores, 8 GB RAM, Chromium 148, identical browsing session):

| Process | Without Potatofy | With Potatofy | Δ |
|---|---:|---:|---:|
| GPU process | 1,860 MB | 1,181 MB | **−679 MB** |
| Main renderer | 1,178 MB | 997 MB | −181 MB |
| Browser | 608 MB | 532 MB | −76 MB |
| **Total peak** | **4,518 MB** | **3,734 MB** | **−784 MB (−17%)** |

That gain comes from blocking trackers and ads before they load, suspending tabs you aren't using, and freezing background JavaScript on tabs you can't see.

---

## Install (Web store version)

```
1. Install Potatofy from chrome web store.
2. Enjoy boost in performance.
3. Note: web store version may be behind on features and bug fixes, to use latest version look below to install unpacked section.
```

## Install (unpacked)

```
1. git clone https://github.com/AryanKingSir/Potatofy-extension.git
2. Open chrome://extensions
3. Toggle "Developer mode" (top-right)
4. Click "Load unpacked" and select the cloned folder
```

No build step. No `node_modules`. The repo is the extension. Works on Chromium, Brave, Edge, and Arc.

---

## Features

All feature toggles default to **on** after install except the two 3rd-party blocks and low-quality images (cloud sync is also off by default). Flip any off in the popup, or whitelist a site with one click to suspend everything for that hostname.

Features are split into two sections in the popup:

**Standard** — conservative defaults that don't break sites:

| Setting | What it does |
|---|---|
| Block trackers & ads | Network-layer block of 182 tracker, ad, and font CDN domains. Google Tag Manager / Analytics are swapped for bundled no-op stand-ins so sites waiting on their callbacks still work, and icon fonts (Material Icons/Symbols) are let through. |
| Auto-suspend idle tabs | Discards tabs after a configurable idle window (1–30 min). Skips pinned, audible, and active tabs, and tabs where you've typed into a form. |
| Memory-pressure auto-discard | If free RAM drops below a threshold (default 500 MB), discards roughly enough idle tabs to cover the shortfall, least-recently-used first. |
| Freeze background JS | Shadows `setTimeout`, `requestAnimationFrame`, `setInterval`, and `requestIdleCallback` on hidden tabs and runs due work in one batch per minute — intervals are batched too, even ones started while visible. Tabs that have played audio are exempt. Everything resumes on tab focus. |
| Pause background videos | Pauses `<video>` and drops `preload` when a tab becomes hidden — videos playing sound are left alone. Restores on tab focus. |
| Lazy-load images | Adds `loading="lazy"`, `decoding="async"`, and `fetchpriority="low"` to images and iframes. |
| Kill CSS animations | Site-wide style override collapsing animation and transition durations to near-zero. |
| Kill autoplay media | Strips `autoplay` from `<video>` and `<audio>` so nothing starts on load. |
| Strip prefetch hints | Removes `preload`, `prefetch`, `preconnect`, `dns-prefetch`, and `modulepreload` link tags. |
| Whitelist | Per-hostname opt-out. Open the popup → Whitelist This Site. All features immediately suspended for that domain. |

**Maximum savings** — aggressive, may break some sites (site killers and deferred video loading are on by default; the rest are opt-in; whitelist to fix):

| Setting | What it does |
|---|---|
| Block 3rd-party scripts | Opt-in. Drops every script not served from the page's own domain at the network layer. Eliminates most trackers, chat widgets, and A/B frameworks. Known first-party asset CDNs (github.com → githubassets.com, x.com → twimg.com, …; see `rules/first-party-cdn.json`) are always allowed, but other sites that depend on CDN-hosted scripts will break — whitelist those. |
| Block 3rd-party images | Opt-in. Foreground potato mode: blocks third-party images on all visible tabs (same first-party CDN allowlist). |
| Site-specific killers | CSS rules that hide DOM bloat per domain: YouTube comments/recommendations, Reddit trending, Twitter trending, Facebook right rail, Amazon sponsored rows, LinkedIn ads, GitHub promoted content, and more. |
| Defer video loading | Forces `preload="none"` on all visible videos; restores on first play. |
| Low-quality images | Strips `srcset` and `sizes` so the browser uses the smallest available source. Opt-in, off by default. |
| Per-site JS / image kill | "Kill JS here" and "Kill images here" buttons in the popup block all scripts or images permanently for the current domain via `contentSettings`. |
| Boost this tab | Temporary tab-scoped aggressive block (scripts + images + media) on the current tab only. Clears on navigation. |

> **Heads-up:** The 3rd-party script/image blocks are off by default. They significantly reduce resource usage, but some sites that rely on 3rd-party scripts for core functionality (certain payment flows, login buttons, embedded players) will need to be whitelisted when they're on.

The popup also has a **"Discard idle tabs now"** button for when RAM is tight right now.

---

## Stats

The popup shows estimated RAM, bandwidth, and CPU saved. These are heuristic estimates per event (tuned in `STATS_WEIGHTS` in `lib/stats-weights.js`), not kernel-level measurements. They are meant to show direction and relative impact, not lab precision.

Settings sync via `chrome.storage.sync` (opt-in, off by default; turning it off on a device clears the synced copy); counters live in `chrome.storage.local`. Session counters reset on browser startup; lifetime counters persist until you reset them.

---

## Permissions

| Permission | Why |
|---|---|
| `tabs` | Read tab URL and activity state for idle-tab suspension and popup hostname display. No tab content is accessed. |
| `storage` | Persist settings (`local`) and stats (`local`). Optionally mirror feature toggles to `sync` if the user opts in. |
| `alarms` | Periodic checks for idle-tab suspension (1 min), memory pressure (1 min), stats flush (1 min), and DNR polling (1 min). |
| `contentSettings` | Per-site JavaScript and image blocking for the "Kill JS here" / "Kill images here" popup buttons. No other content setting is touched. |
| `declarativeNetRequest` | Static block rules (trackers, ads, font CDNs), first-party CDN allow rules, redirects of Google Tag Manager / Analytics to bundled no-op stand-ins (`surrogates/`, exposed as `web_accessible_resources` so the redirect can load them), and dynamic whitelist allow-rules. All rules ship in the extension — no remote fetch. |
| `declarativeNetRequestFeedback` | Polls `getMatchedRules()` once per minute to count blocked requests for popup statistics. Only rule IDs and timestamps are read — no request URLs or page content. |
| `system.memory` | Reads free RAM every 1 min for the memory-pressure auto-discard path. Not stored or transmitted. |
| `windows` | Iterates open windows when discarding idle tabs to correctly skip the active tab in each window. |
| `host_permissions: <all_urls>` | Required for (1) declarative blocking rules that must apply to all domains, and (2) the MAIN-world content script that overrides `window.setTimeout` / `window.requestAnimationFrame` to freeze background timers. |

### Why MAIN world?

The content script runs in `"world": "MAIN"` because it must override `window.setTimeout` and `window.requestAnimationFrame`. These are native browser globals on the page's own JavaScript context — an isolated-world content script cannot write to them. The script does not read page content, does not extract data, and does not communicate with page scripts. It only wraps two timer functions to suppress callbacks when `document.visibilityState === 'hidden'`, then restores the originals when the tab becomes visible again.

---

## Dev

Edit any file, then click **Reload** on Potatofy's card at `chrome://extensions`. Service-worker logs are behind the "Service worker" link on the same card; popup logs behind right-click → Inspect popup.

Built-in diagnostics: open the popup and click **Run Diagnostics** (visible in dev/unpacked builds only). The suite runs tests covering formatters, settings round-trip, stats math, boost behaviour, and whitelist storage. The full report renders in the popup itself.

Automated tests (Node 20+; not needed to load the extension):

```
npm install
npm test                                  # unit tests: service worker against a fake chrome.* API, timer throttle, lib/
npx playwright install chromium           # once
npm run test:e2e                          # loads the unpacked extension in real Chromium
```

CI runs both on every push and pull request (`.github/workflows/ci.yml`).

---

## License

GPLv3. See [LICENSE](LICENSE).
