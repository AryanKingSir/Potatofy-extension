// In-memory fake of the chrome.* APIs the service worker uses. Each call to
// createChrome() returns an isolated browser: storage, DNR rules, tabs, alarms.
// Tests drive the real service-worker.js through it (see loadServiceWorker in
// sw-harness.js), so the same tests keep passing across internal refactors.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXT_ORIGIN = 'chrome-extension://testextid/';

export function makeEvent() {
  const listeners = [];
  return {
    addListener: (fn) => { listeners.push(fn); },
    removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    hasListener: (fn) => listeners.includes(fn),
    dispatch: (...args) => listeners.map(fn => fn(...args)),
    get listeners() { return listeners; }
  };
}

const clone = (v) => (v === undefined ? undefined : structuredClone(v));

function makeStorageArea(areaName, onChanged, extra = {}) {
  let data = Object.create(null);
  const area = {
    async get(keys) {
      if (keys == null) return clone({ ...data });
      if (typeof keys === 'string') keys = [keys];
      const out = {};
      if (Array.isArray(keys)) {
        for (const k of keys) if (k in data) out[k] = clone(data[k]);
      } else {
        for (const [k, def] of Object.entries(keys)) out[k] = k in data ? clone(data[k]) : def;
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: clone(data[k]), newValue: clone(v) };
        data[k] = clone(v);
      }
      queueMicrotask(() => onChanged.dispatch(changes, areaName));
    },
    async remove(keys) {
      if (typeof keys === 'string') keys = [keys];
      const changes = {};
      for (const k of keys) {
        if (k in data) { changes[k] = { oldValue: clone(data[k]) }; delete data[k]; }
      }
      if (Object.keys(changes).length) queueMicrotask(() => onChanged.dispatch(changes, areaName));
    },
    async clear() { data = Object.create(null); },
    _dump: () => clone({ ...data }),
    ...extra
  };
  return area;
}

function makeRuleStore(kind) {
  const rules = new Map();
  return {
    async get() { return [...rules.values()].map(clone); },
    async update({ removeRuleIds = [], addRules = [] } = {}) {
      const next = new Map(rules);
      for (const id of removeRuleIds) next.delete(id);
      for (const r of addRules) {
        if (!Number.isInteger(r.id) || r.id < 1) throw new Error(`${kind}: invalid rule id ${r.id}`);
        if (next.has(r.id)) throw new Error(`${kind}: Rule with id ${r.id} already exists`);
        next.set(r.id, clone(r));
      }
      rules.clear();
      for (const [k, v] of next) rules.set(k, v);
    },
    _rules: rules
  };
}

export function createChrome({ manifest } = {}) {
  const storageOnChanged = makeEvent();
  const dynamic = makeRuleStore('dynamic');
  const session = makeRuleStore('session');
  const enabledRulesets = new Set(['static-blocking-rules', 'font-blocking-rules', 'first-party-cdn-rules']);
  let matchedRules = []; // [{ rule:{ruleId, rulesetId}, timeStamp, tabId }]
  let memInfo = { capacity: 8 * 1024 ** 3, availableCapacity: 4 * 1024 ** 3 };

  // ----- tabs / windows -----
  const tabs = new Map();      // id -> tab
  const windows = new Map();   // id -> { id, focused }
  let nextTabId = 1;
  const tabMessages = [];      // { tabId, msg, opts }
  const createdTabs = [];      // urls passed to tabs.create

  function addWindow({ id = windows.size + 1, focused = true } = {}) {
    if (focused) for (const w of windows.values()) w.focused = false;
    windows.set(id, { id, focused, type: 'normal' });
    return id;
  }
  function addTab(props = {}) {
    const id = props.id ?? nextTabId++;
    if (props.id != null && props.id >= nextTabId) nextTabId = props.id + 1;
    const windowId = props.windowId ?? (windows.size ? [...windows.keys()][0] : addWindow());
    const tab = {
      id, windowId, index: 0, active: false, pinned: false, audible: false,
      discarded: false, autoDiscardable: true, url: 'https://example.com/',
      lastAccessed: Date.now(), status: 'complete', ...props
    };
    tabs.set(id, tab);
    return tab;
  }

  const chrome = {
    runtime: {
      id: 'testextid',
      getURL: (p) => EXT_ORIGIN + String(p).replace(/^\//, ''),
      getManifest: () => manifest || { version: '2.0.0' },
      onMessage: makeEvent(),
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onSuspend: makeEvent(),
      lastError: undefined
    },
    storage: {
      onChanged: storageOnChanged,
      local: makeStorageArea('local', storageOnChanged),
      session: makeStorageArea('session', storageOnChanged),
      sync: makeStorageArea('sync', storageOnChanged, { QUOTA_BYTES_PER_ITEM: 8192 })
    },
    declarativeNetRequest: {
      getDynamicRules: () => dynamic.get(),
      updateDynamicRules: (o) => dynamic.update(o),
      getSessionRules: () => session.get(),
      updateSessionRules: (o) => session.update(o),
      async updateEnabledRulesets({ enableRulesetIds = [], disableRulesetIds = [] } = {}) {
        for (const id of disableRulesetIds) enabledRulesets.delete(id);
        for (const id of enableRulesetIds) enabledRulesets.add(id);
      },
      async getEnabledRulesets() { return [...enabledRulesets]; },
      async getMatchedRules(filter = {}) {
        const min = filter.minTimeStamp || 0;
        return { rulesMatchedInfo: matchedRules.filter(m => m.timeStamp >= min && (filter.tabId == null || m.tabId === filter.tabId)).map(clone) };
      }
    },
    contentSettings: {
      javascript: makeContentSetting(),
      images: makeContentSetting()
    },
    tabs: {
      async query(q = {}) {
        let list = [...tabs.values()];
        if (q.active !== undefined) list = list.filter(t => t.active === q.active);
        if (q.windowId !== undefined) list = list.filter(t => t.windowId === q.windowId);
        if (q.currentWindow) {
          const focused = [...windows.values()].find(w => w.focused);
          list = list.filter(t => focused && t.windowId === focused.id);
        }
        return list.map(clone);
      },
      async get(id) {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return clone(tabs.get(id));
      },
      async discard(id) {
        const t = tabs.get(id);
        if (!t || t.active) return undefined;
        t.discarded = true;
        return clone(t);
      },
      async reload() {},
      async create(props) {
        const t = addTab({ url: props.url, active: props.active !== false });
        createdTabs.push(props.url);
        return clone(t);
      },
      async sendMessage(tabId, msg, opts) {
        tabMessages.push({ tabId, msg: clone(msg), opts: clone(opts) });
        if (!tabs.has(tabId)) throw new Error('Could not establish connection. Receiving end does not exist.');
      },
      onActivated: makeEvent(),
      onUpdated: makeEvent(),
      onRemoved: makeEvent()
    },
    windows: {
      WINDOW_ID_NONE: -1,
      async getAll({ populate } = {}) {
        return [...windows.values()].map(w => ({
          ...clone(w),
          ...(populate ? { tabs: [...tabs.values()].filter(t => t.windowId === w.id).map(clone) } : {})
        }));
      },
      async getLastFocused() {
        const w = [...windows.values()].find(x => x.focused) || [...windows.values()][0];
        return w ? clone(w) : undefined;
      },
      onFocusChanged: makeEvent()
    },
    alarms: (() => {
      const alarms = new Map();
      return {
        async create(name, opts) { alarms.set(name, { name, ...opts }); },
        async get(name) { return alarms.has(name) ? clone(alarms.get(name)) : undefined; },
        async clear(name) { return alarms.delete(name); },
        async getAll() { return [...alarms.values()].map(clone); },
        onAlarm: makeEvent()
      };
    })(),
    system: {
      memory: { async getInfo() { return clone(memInfo); } }
    },
    action: {
      badgeText: '',
      async setBadgeText({ text }) { chrome.action.badgeText = text; },
      async setBadgeBackgroundColor() {}
    }
  };

  // Test-only controls, kept off the real API surface.
  const control = {
    addWindow, addTab, tabs, windows, tabMessages, createdTabs,
    dynamicRules: () => [...dynamic._rules.values()],
    sessionRules: () => [...session._rules.values()],
    enabledRulesets,
    setMatchedRules(list) { matchedRules = list; },
    setMemory(info) { memInfo = { ...memInfo, ...info }; },
    fireAlarm(name) { return chrome.alarms.onAlarm.dispatch({ name }); }
  };
  return { chrome, control };
}

function makeContentSetting() {
  const rules = new Map(); // primaryPattern -> setting
  return {
    async set({ primaryPattern, setting }) {
      if (!/^\*:\/\/(\*\.)?[^/*]+\/\*$/.test(primaryPattern)) throw new Error(`invalid pattern ${primaryPattern}`);
      rules.set(primaryPattern, setting);
    },
    async clear() { rules.clear(); },
    _rules: rules
  };
}

// fetch() stand-in for chrome-extension:// URLs (the SW fetches
// rules/site-killers.json). Reads the file from the repo checkout.
export async function extensionFetch(url) {
  const u = String(url);
  if (!u.startsWith(EXT_ORIGIN)) throw new TypeError(`unexpected fetch in test: ${u}`);
  const text = await readFile(path.join(ROOT, u.slice(EXT_ORIGIN.length)), 'utf8');
  return { ok: true, json: async () => JSON.parse(text), text: async () => text };
}

export { ROOT };
