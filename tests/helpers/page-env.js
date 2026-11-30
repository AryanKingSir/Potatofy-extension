// Fake page (window/document + manual clock) for running MAIN-world scripts
// such as main-throttle.js in Node's vm. Timers only fire inside advance().

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { ROOT } from './chrome-mock.js';

export function loadPageScript(relPath) {
  const src = readFileSync(path.join(ROOT, relPath), 'utf8');
  let now = 0, nextId = 1;
  const timers = new Map(); // id -> { fn, at, interval }
  const listeners = { message: [], visibilitychange: [] };
  const document = {
    visibilityState: 'visible',
    addEventListener: (t, f) => listeners[t] && listeners[t].push(f),
  };
  const window = {
    setTimeout: (fn, d) => { const id = nextId++; timers.set(id, { fn, at: now + (d || 0) }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, d) => { const id = nextId++; timers.set(id, { fn, at: now + d, interval: d }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => { const id = nextId++; timers.set(id, { fn, at: now + 16 }); return id; },
    cancelAnimationFrame: (id) => { timers.delete(id); },
    requestIdleCallback: (fn) => { const id = nextId++; timers.set(id, { fn, at: now + 1 }); return id; },
    cancelIdleCallback: (id) => { timers.delete(id); },
    addEventListener: (t, f) => listeners[t] && listeners[t].push(f),
  };
  window.window = window;
  const native = { ...window };
  const ctx = vm.createContext({ window, document, Map, Array, Reflect, Object, Math, Number, console, Date: { now: () => now } });
  vm.runInContext(src, ctx);
  return {
    window, document, native,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let best = null;
        for (const [id, t] of timers) if (t.at <= end && (!best || t.at < best[1].at)) best = [id, t];
        if (!best) break;
        const [id, t] = best;
        now = t.at;
        if (t.interval) t.at = now + t.interval; else timers.delete(id);
        t.fn();
      }
      now = end;
    },
    post(data) { for (const f of listeners.message) f({ source: window, data: { __ptfy: '__ptfy_thr', ...data } }); },
    setHidden(h) { document.visibilityState = h ? 'hidden' : 'visible'; for (const f of listeners.visibilitychange) f(); },
  };
}
