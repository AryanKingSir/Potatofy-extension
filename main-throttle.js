// Potatofy — MAIN-world timer throttle.
//
// Why this file exists: overriding window.setTimeout / requestAnimationFrame so
// the PAGE's own background timers are throttled requires running in the page's
// MAIN world. But MAIN-world scripts have no access to chrome.* APIs (chrome.runtime
// is undefined there), which is exactly the SEC-01 bug that broke the old single
// MAIN-world content script. So Potatofy now splits in two:
//   - content-script.js runs in the ISOLATED world (has chrome.runtime; owns all
//     messaging, DOM features, observers, calibration).
//   - this file runs in the MAIN world (manifest content_scripts world:"MAIN") and
//     does ONE thing: throttle the page's setTimeout/rAF on hidden tabs.
// The ISOLATED script drives this one with a single boolean (jsThrottleEnabled)
// over window.postMessage. The payload carries no privileged data, so a page
// spoofing the message can only toggle throttling of its own timers — harmless.
(function () {
  'use strict';

  // Saved originals — captured at document_start before any page script can
  // override them.
  const _setTimeout            = window.setTimeout.bind(window);
  const _clearTimeout          = window.clearTimeout.bind(window);
  const _requestAnimationFrame = (window.requestAnimationFrame || function () { return 0; }).bind(window);
  const _cancelAnimationFrame  = (window.cancelAnimationFrame  || function () {}).bind(window);
  const _setInterval           = window.setInterval.bind(window);
  const _clearInterval         = window.clearInterval.bind(window);
  const _requestIdleCallback   = (window.requestIdleCallback || function (cb) { return _setTimeout(cb, 1); }).bind(window);
  const _cancelIdleCallback    = (window.cancelIdleCallback  || function () {}).bind(window);

  // Native Map/Array method references, captured before any page script can
  // pollute Map.prototype or reassign Array.from (BUG-51). All queue access
  // below goes through these instead of calling the instance methods directly.
  const _mapSet     = Map.prototype.set;
  const _mapGet     = Map.prototype.get;
  const _mapHas     = Map.prototype.has;
  const _mapDelete  = Map.prototype.delete;
  const _mapClear   = Map.prototype.clear;
  const _mapKeys    = Map.prototype.keys;
  const _mapEntries = Map.prototype.entries;
  const _arrayFrom  = Array.from;
  const _reflectApply = Reflect.apply;
  const _hasOwnProperty = Object.prototype.hasOwnProperty;
  function mapSet(m, k, v) { return _mapSet.call(m, k, v); }
  function mapGet(m, k) { return _mapGet.call(m, k); }
  function mapHas(m, k) { return _mapHas.call(m, k); }
  function mapDelete(m, k) { return _mapDelete.call(m, k); }
  function mapClear(m) { return _mapClear.call(m); }
  function mapKeys(m) { return _mapKeys.call(m); }
  function mapEntries(m) { return _mapEntries.call(m); }

  // Discriminator for the cross-world handshake. Fixed (not randomized) because
  // both worlds must agree on it without a negotiation round-trip; the payload is
  // only a boolean so a fixed tag costs nothing in security terms.
  const MSG_TAG = '__ptfy_thr';

  // Effective throttle flag, pushed from the ISOLATED world: the setting AND not
  // exempt (H2 — the tab has played audio, e.g. a call or music player).
  let jsThrottleEnabled = false;
  let active = false;            // whether our overrides are currently installed

  function isHidden() { return document.visibilityState === 'hidden'; }

  // M3 — Zone.js (Angular) tracks async work per zone. A callback our shadow
  // queues never goes through Zone's own timer wrapper, so it would later run
  // outside the app's zone and Angular wouldn't run change detection after it.
  // Capture the zone at queue time and schedule/run inside it.
  function currentZone() {
    try {
      const Z = window.Zone;
      const z = Z && Z.current;
      return z && z !== Z.root && typeof z.run === 'function' ? z : null;
    } catch (e) { return null; }
  }
  function inZone(zone, fn) { return zone ? zone.run(fn) : fn(); }

  // M3 — schedule through whatever was on window.* before our shadow (a library
  // wrapper such as Zone.js or Sentry, or the native), not straight to the
  // captured native — calling the native directly silently cut those wrappers
  // out. The re-entrancy guard stops a wrapper that itself calls back into our
  // shadow from looping (mirrors forwardCancel below).
  let inCallThrough = false;
  function callThrough(saved, native, args) {
    if (typeof saved === 'function' && !inCallThrough) {
      inCallThrough = true;
      try { return _reflectApply(saved, window, args); } finally { inCallThrough = false; }
    }
    return _reflectApply(native, window, args);
  }

  // Runs a queued callback the way the native timer would (this === window),
  // inside its captured zone. Errors surface natively (window.onerror / error
  // trackers) via a fresh macrotask instead of unwinding into our own stack.
  function runQueued(fn, args, zone) {
    try {
      inZone(zone, () => fn.apply(window, args));
    } catch (e) {
      _setTimeout(() => { throw e; }, 0);
    }
  }

  // ---- Suppressed setTimeout queue (QUALITY-02): defer, don't drop ----
  // The pre-fix code returned a sentinel id and silently discarded the callback,
  // permanently breaking recursive timeout chains (SPA autosave, heartbeats) on
  // hidden tabs. We now queue the callback; due callbacks run on the
  // once-a-minute hidden tick (see hiddenTick) and the rest are replayed when
  // the tab returns to the foreground — same queue/drain shape as rAF below.
  //
  // Synthetic ids live in the upper 30 bits (high, unpredictable, disjoint from
  // real low-integer timer ids) so shadowedClearTimeout can forward unknown ids
  // to the native clearTimeout without collision.
  const pendingTimers = new Map();
  // synthetic id -> native id, for entries that have been drained (promoted
  // to a real, delay-preserving native setTimeout) but haven't fired yet —
  // lets shadowedClearTimeout keep cancelling them through that window.
  const rescheduledTimers = new Map();
  let timerSeq = ((Math.random() * 0x3FFFFFFF) | 0) + 0x40000000;
  // Raised from 240 — the file's own design says "defer, don't drop" (see
  // above), but the old cap silently dropped the oldest (potentially most
  // important, e.g. autosave) queued callback once exceeded, which happens
  // quickly on long-hidden tabs with many small timeouts. A much larger cap
  // makes silent drops for a legitimate page essentially unreachable while
  // still bounding worst-case memory for a runaway page.
  const MAX_PENDING_TIMERS = 2000;

  // ---- Suppressed rAF queue (negative ids, native-disjoint) ----
  const pendingRaf = new Map();
  // synthetic id -> native id, for the window between drain (re-dispatch to
  // the native rAF, which mints a NEW native id) and the callback actually
  // firing — without this, a page that called cancelAnimationFrame(oldId)
  // during that window found nothing to cancel (the native API doesn't
  // recognize our synthetic negative ids) and the "cancelled" frame ran anyway.
  const rescheduledRaf = new Map();
  // Seeded at a high positive constant (disjoint from real native rAF ids,
  // which are small increasing positive integers) and incremented, rather than
  // starting at 0 and decrementing, so synthetic ids are never negative/zero —
  // page code that gates on `if (rafId > 0)` before treating an id as valid
  // no longer misbehaves on synthetic ids minted while hidden+throttled.
  let rafCounter = 0x20000000;
  const MAX_PENDING_RAF = 240;

  // typeof fn === 'function' used to let legacy string-eval timers
  // (setTimeout("code()", delay)) fall straight through to the native timer,
  // bypassing the throttle entirely. Wrap strings in a thunk so they queue
  // like any other callback.
  function toCallable(fn) {
    if (typeof fn === 'function') return fn;
    if (typeof fn === 'string') {
      const code = fn;
      return () => { (0, eval)(code); }; // indirect eval — runs in global scope, matching native setTimeout("code")
    }
    return null;
  }

  function shadowedSetTimeout(fn, delay, ...args) {
    if (isHidden() && jsThrottleEnabled) {
      const callable = toCallable(fn);
      if (callable) {
        const id = ++timerSeq;
        mapSet(pendingTimers, id, { fn: callable, args, delay: Math.max(0, Number(delay) || 0), queuedAt: Date.now(), zone: currentZone() });
        if (pendingTimers.size > MAX_PENDING_TIMERS) {
          const oldest = mapKeys(pendingTimers).next().value; // Map preserves insertion order
          mapDelete(pendingTimers, oldest);
        }
        return id;
      }
    }
    return callThrough(savedSetTimeout, _setTimeout, [fn, delay, ...args]);
  }

  function shadowedClearTimeout(id) {
    id = Number(id); // synthetic ids are numeric Map keys; coerce so
                      // clearTimeout(String(id)) still finds the entry
                      // instead of silently falling through to the native
                      // no-op (BUG-71)
    // Timeouts and intervals share one id pool, so clearTimeout(intervalId) is
    // legal. Route our interval ids to the interval path — forwarding them to
    // the native function left the activeIntervals entry behind (resurrected by
    // resumeActiveIntervals on the next hide/show) or, for a synthetic id,
    // cancelled nothing at all.
    if (mapHas(pendingIntervals, id) || mapHas(activeIntervals, id)) return shadowedClearInterval(id);
    if (mapDelete(pendingTimers, id)) { maybeReleaseCancelOverrides(); return; }
    if (mapHas(rescheduledTimers, id)) {
      forwardCancel(savedClearTimeout, _clearTimeout, mapGet(rescheduledTimers, id));
      mapDelete(rescheduledTimers, id);
      maybeReleaseCancelOverrides();
      return;
    }
    return forwardCancel(savedClearTimeout, _clearTimeout, id);
  }

  function shadowedRequestAnimationFrame(cb) {
    if (isHidden() && jsThrottleEnabled) {
      const id = ++rafCounter; // high positive range → can never collide with a real native id
      mapSet(pendingRaf, id, { cb, zone: currentZone() });
      if (pendingRaf.size > MAX_PENDING_RAF) {
        const oldest = mapKeys(pendingRaf).next().value;
        mapDelete(pendingRaf, oldest);
      }
      return id;
    }
    return callThrough(savedRAF, _requestAnimationFrame, [cb]);
  }

  function shadowedCancelAnimationFrame(id) {
    id = Number(id); // see shadowedClearTimeout — coerce so a stringified id
                      // still matches the numeric Map key (BUG-71)
    if (mapDelete(pendingRaf, id)) { maybeReleaseCancelOverrides(); return; }
    if (mapHas(rescheduledRaf, id)) {
      forwardCancel(savedCAF, _cancelAnimationFrame, mapGet(rescheduledRaf, id));
      mapDelete(rescheduledRaf, id);
      maybeReleaseCancelOverrides();
      return;
    }
    forwardCancel(savedCAF, _cancelAnimationFrame, id);
  }

  function drainPendingTimers() {
    if (pendingTimers.size === 0) return;
    const now = Date.now();
    const ids = _arrayFrom(mapKeys(pendingTimers));
    for (const id of ids) {
      const item = mapGet(pendingTimers, id);
      if (!item) continue; // already cancelled earlier in this same loop
      mapDelete(pendingTimers, id); // delete BEFORE scheduling so shadowedClearTimeout
                                 // can't find a stale entry for an id that's already
                                 // been promoted to a native reschedule
      const remaining = Math.max(0, item.delay - (now - item.queuedAt));
      // Reschedule with the REMAINING delay via the native timer instead of
      // firing instantly — preserves the page's requested timing (a 5-minute
      // timer doesn't fast-forward to "now" just because the tab refocused
      // 10 seconds in) and naturally spreads a large queued batch out over
      // real time instead of bursting it all in one synchronous loop.
      // Native setTimeout guarantees `this === window` inside the callback;
      // runQueued keeps that contract and lets errors surface natively.
      const nativeId = inZone(item.zone, () => callThrough(savedSetTimeout, _setTimeout, [() => {
        mapDelete(rescheduledTimers, id);
        maybeReleaseCancelOverrides();
        runQueued(item.fn, item.args, item.zone);
      }, remaining]));
      mapSet(rescheduledTimers, id, nativeId);
    }
  }

  function drainPendingRaf() {
    if (pendingRaf.size === 0) return;
    const entries = _arrayFrom(mapEntries(pendingRaf));
    mapClear(pendingRaf);
    for (const [id, { cb, zone }] of entries) {
      try {
        const nativeId = inZone(zone, () => callThrough(savedRAF, _requestAnimationFrame, [(ts) => {
          mapDelete(rescheduledRaf, id);
          maybeReleaseCancelOverrides();
          inZone(zone, () => cb(ts)); // let errors surface natively — don't swallow them here
        }]));
        mapSet(rescheduledRaf, id, nativeId);
      } catch (e) {}
    }
  }

  // ---- requestIdleCallback shadowing (mirrors the setTimeout queue) ----
  // Previously entirely unshadowed: background idle-loop scripts bypassed
  // the throttle completely.
  const pendingIdleCallbacks = new Map(); // synthetic id -> { cb, opts }
  let idleSeq = ((Math.random() * 0x3FFFFFFF) | 0) + 0x60000000;
  // synthetic id -> native id, for entries that have been drained (promoted to
  // a real requestIdleCallback) but haven't fired yet — mirrors
  // rescheduledTimers/rescheduledRaf so shadowedCancelIdleCallback can still
  // cancel them through that window.
  const rescheduledIdleCallbacks = new Map();
  const MAX_PENDING_IDLE_CALLBACKS = 240;

  function shadowedRequestIdleCallback(cb, opts) {
    if (isHidden() && jsThrottleEnabled && typeof cb === 'function') {
      const id = ++idleSeq;
      mapSet(pendingIdleCallbacks, id, { cb, opts, zone: currentZone() });
      if (pendingIdleCallbacks.size > MAX_PENDING_IDLE_CALLBACKS) {
        const oldest = mapKeys(pendingIdleCallbacks).next().value;
        mapDelete(pendingIdleCallbacks, oldest);
      }
      return id;
    }
    return callThrough(savedRIC, _requestIdleCallback, [cb, opts]);
  }

  function shadowedCancelIdleCallback(id) {
    const key = Number(id); // see shadowedClearTimeout (BUG-71)
    if (mapDelete(pendingIdleCallbacks, key)) { maybeReleaseCancelOverrides(); return; }
    if (mapHas(rescheduledIdleCallbacks, key)) {
      forwardCancel(savedCIC, _cancelIdleCallback, mapGet(rescheduledIdleCallbacks, key));
      mapDelete(rescheduledIdleCallbacks, key);
      maybeReleaseCancelOverrides();
      return;
    }
    return forwardCancel(savedCIC, _cancelIdleCallback, id);
  }

  function drainPendingIdleCallbacks() {
    if (pendingIdleCallbacks.size === 0) return;
    const entries = _arrayFrom(mapEntries(pendingIdleCallbacks));
    mapClear(pendingIdleCallbacks);
    for (const [id, { cb, opts, zone }] of entries) {
      try {
        const nativeId = inZone(zone, () => callThrough(savedRIC, _requestIdleCallback, [(deadline) => {
          mapDelete(rescheduledIdleCallbacks, id);
          maybeReleaseCancelOverrides();
          inZone(zone, () => cb(deadline));
        }, opts]));
        mapSet(rescheduledIdleCallbacks, id, nativeId);
      } catch (e) {}
    }
  }

  // ---- setInterval shadowing ----
  // Previously entirely unshadowed: any interval a page created ran on its
  // native cadence regardless of throttling, bypassing the JS-throttle
  // feature for one of the most common background-polling patterns. Mirrors
  // shadowedSetTimeout's scope for intervals CREATED while hidden
  // (pendingIntervals below, drained into activeIntervals — see
  // drainPendingIntervals). An interval created while visible is armed as a
  // real native interval right away, but is tracked in activeIntervals so
  // that if the tab is later hidden, sync() can pause it (clear the native
  // timer, keep the bookkeeping) and resume it on refocus — instead of
  // letting it run at full native cadence forever in the background, which
  // used to defeat the throttle for this case. An interval created while
  // hidden goes through the same activeIntervals pause/resume path once
  // drained, so a SECOND hide/show cycle pauses it too, not just the first.
  const pendingIntervals = new Map(); // synthetic id -> { fn, args, delay, zone, lastRun }
  let intervalSeq = ((Math.random() * 0x3FFFFFFF) | 0) + 0x50000000;
  const MAX_PENDING_INTERVALS = 2000;

  // returnedId -> { fn, args, delay, nativeId, zone, lastRun }. nativeId is null while
  // paused (tab hidden); the map key is whatever id the page holds onto and
  // passes to clearInterval — the native id at creation time for an
  // interval created while visible, or the original synthetic id for one
  // drained out of pendingIntervals (drainPendingIntervals mints a NEW
  // native id on drain, but the page still only knows the synthetic one) —
  // so the key must never change after insertion, even though the nativeId
  // field inside the entry does (on pause/resume, and on drain).
  const activeIntervals = new Map();
  const MAX_ACTIVE_INTERVALS = 2000;

  function shadowedSetInterval(fn, delay, ...args) {
    if (isHidden() && jsThrottleEnabled) {
      const callable = toCallable(fn);
      if (callable) {
        const id = ++intervalSeq;
        mapSet(pendingIntervals, id, { fn: callable, args, delay, zone: currentZone(), lastRun: Date.now() });
        if (pendingIntervals.size > MAX_PENDING_INTERVALS) {
          const oldest = mapKeys(pendingIntervals).next().value;
          mapDelete(pendingIntervals, oldest);
        }
        return id;
      }
    }
    // Reached through a reference the page captured while we were installed,
    // after removeIntervalOverrides() restored the native clearInterval: don't
    // track it — the page clears it natively, and a lingering entry would be
    // "resumed" (resurrected) on the next hide/show once throttling is back on.
    if (!intervalOverridesActive) return callThrough(savedSetInterval, _setInterval, [fn, delay, ...args]);
    const zone = currentZone();
    const nativeId = callThrough(savedSetInterval, _setInterval, [fn, delay, ...args]);
    mapSet(activeIntervals, nativeId, { fn, args, delay, nativeId, zone, lastRun: Date.now() });
    if (activeIntervals.size > MAX_ACTIVE_INTERVALS) {
      const oldest = mapKeys(activeIntervals).next().value;
      mapDelete(activeIntervals, oldest);
    }
    return nativeId;
  }

  function shadowedClearInterval(id) {
    // Coerce for lookups only (see shadowedClearTimeout, BUG-71); ids we don't
    // own are forwarded unchanged, as before.
    const key = Number(id);
    // Reverse of the clearTimeout(intervalId) case above.
    if (mapHas(pendingTimers, key) || mapHas(rescheduledTimers, key)) return shadowedClearTimeout(key);
    if (mapDelete(pendingIntervals, key)) { maybeReleaseCancelOverrides(); return; }
    if (mapHas(activeIntervals, key)) {
      const entry = mapGet(activeIntervals, key);
      if (entry.nativeId !== null) forwardCancel(savedClearInterval, _clearInterval, entry.nativeId);
      mapDelete(activeIntervals, key);
      maybeReleaseCancelOverrides();
      return;
    }
    return forwardCancel(savedClearInterval, _clearInterval, id);
  }

  function drainPendingIntervals() {
    if (pendingIntervals.size === 0) return;
    const entries = _arrayFrom(mapEntries(pendingIntervals));
    mapClear(pendingIntervals);
    for (const [id, { fn, args, delay, zone }] of entries) {
      try {
        // Mints a NEW native id (distinct from the synthetic `id` the page
        // holds) — same shape as a visible-creation entry, just keyed by the
        // synthetic id instead of the (here, irrelevant to the page) native
        // one. Registering into activeIntervals rather than a separate
        // rescheduled-only map means pauseActiveIntervals/resumeActiveIntervals
        // (walked from sync() on every hide/show, not just the first) pick
        // this interval up on every subsequent cycle, and
        // shadowedClearInterval keeps a single lookup path for it after drain.
        const nativeId = inZone(zone, () => callThrough(savedSetInterval, _setInterval, [fn, delay, ...args]));
        mapSet(activeIntervals, id, { fn, args, delay, nativeId, zone, lastRun: Date.now() });
        if (activeIntervals.size > MAX_ACTIVE_INTERVALS) {
          const oldest = mapKeys(activeIntervals).next().value;
          mapDelete(activeIntervals, oldest);
        }
      } catch (e) {}
    }
  }

  // Pauses intervals that were created (and left running) while the tab was
  // visible — see activeIntervals above. Called from sync() right before a
  // hide+throttle transition: clears each one's native timer but keeps the
  // map entry (nativeId set to null) so shadowedClearInterval can still find
  // it by the page's id, and resumeActiveIntervals() can re-arm it later.
  function pauseActiveIntervals() {
    for (const [, entry] of mapEntries(activeIntervals)) {
      if (entry.nativeId !== null) {
        forwardCancel(savedClearInterval, _clearInterval, entry.nativeId);
        entry.nativeId = null;
        // Approximation for hiddenTick's "is it due" check — the native timer's
        // last fire time isn't observable.
        entry.lastRun = Date.now();
      }
    }
  }

  // Re-arms intervals paused by pauseActiveIntervals() when the tab is shown
  // again. Interval semantics have no "remaining time" to preserve, so resume
  // simply starts a fresh native interval at full `delay` — same cadence as
  // when the interval was first created.
  function resumeActiveIntervals() {
    for (const [, entry] of mapEntries(activeIntervals)) {
      if (entry.nativeId === null) {
        try {
          entry.nativeId = inZone(entry.zone, () =>
            callThrough(savedSetInterval, _setInterval, [entry.fn, entry.delay, ...entry.args]));
        } catch (e) {}
      }
    }
  }

  // ---- Once-a-minute hidden tick (H2) ----
  // Hidden+throttled pages used to have their timers frozen outright until the
  // tab was shown again, which killed heartbeats and reconnect timers (chat
  // apps stopped getting notifications, calls dropped). Instead, due work now
  // runs in a single batch once a minute — the same cadence as Chrome's own
  // intensive background throttling, applied immediately rather than after five
  // minutes. Recursive chains keep going (a callback that re-arms setTimeout
  // while hidden is queued again for the next tick).
  const HIDDEN_TICK_MS = 60 * 1000;
  let hiddenTickId = null;

  function startHiddenTick() {
    if (hiddenTickId === null) hiddenTickId = _setInterval(hiddenTick, HIDDEN_TICK_MS);
  }

  function stopHiddenTick() {
    if (hiddenTickId !== null) { _clearInterval(hiddenTickId); hiddenTickId = null; }
  }

  function hiddenTick() {
    if (!(jsThrottleEnabled && isHidden())) { stopHiddenTick(); return; }
    const now = Date.now();
    // Due one-shot timeouts.
    for (const [id, item] of _arrayFrom(mapEntries(pendingTimers))) {
      if (now - item.queuedAt < item.delay) continue;
      if (!mapDelete(pendingTimers, id)) continue; // cancelled earlier in this tick
      runQueued(item.fn, item.args, item.zone);
    }
    // Intervals: created while hidden (pending) or paused on hide (nativeId
    // null). Each runs at most once per tick, if its delay has elapsed.
    const intervals = _arrayFrom(mapEntries(pendingIntervals))
      .concat(_arrayFrom(mapEntries(activeIntervals)));
    for (const [id, entry] of intervals) {
      if (entry.nativeId != null) continue; // still armed natively
      if (!mapHas(pendingIntervals, id) && !mapHas(activeIntervals, id)) continue; // cleared this tick
      if (now - (entry.lastRun || 0) < Math.max(0, Number(entry.delay) || 0)) continue;
      entry.lastRun = now;
      const fn = toCallable(entry.fn);
      if (fn) runQueued(fn, entry.args, entry.zone);
    }
    // Idle callbacks: hand them to the real requestIdleCallback. rAF stays
    // queued — Chrome doesn't fire animation frames in hidden tabs anyway.
    drainPendingIdleCallbacks();
  }

  // toString/name spoofing: without this, `window.setTimeout.toString()` (or
  // `.name`) on a hidden+throttled tab would reveal the shadow function's
  // real source/identifier instead of matching a native-code stub, trivially
  // exposing the extension's presence to page script. setInterval/
  // clearInterval are installed for the whole page lifetime whenever
  // throttling is on (not just while hidden — see installIntervalOverrides
  // below), so `.name` alone is enough to detect this extension on any page,
  // any time, if left unspoofed.
  function spoofNative(fn, name) {
    Object.defineProperty(fn, 'name', { value: name, configurable: true });
    // Native timer functions all report .length === 1 (one required arg),
    // regardless of how many params the real implementation accepts — the
    // shadow functions' real JS param counts (e.g. shadowedSetInterval's 2)
    // would otherwise be a detectable mismatch against window.setInterval.length.
    Object.defineProperty(fn, 'length', { value: 1, configurable: true });
    fn.toString = () => `function ${name}() { [native code] }`;
    return fn;
  }
  spoofNative(shadowedSetTimeout, 'setTimeout');
  spoofNative(shadowedClearTimeout, 'clearTimeout');
  spoofNative(shadowedRequestAnimationFrame, 'requestAnimationFrame');
  spoofNative(shadowedCancelAnimationFrame, 'cancelAnimationFrame');
  spoofNative(shadowedSetInterval, 'setInterval');
  spoofNative(shadowedClearInterval, 'clearInterval');
  spoofNative(shadowedRequestIdleCallback, 'requestIdleCallback');
  spoofNative(shadowedCancelIdleCallback, 'cancelIdleCallback');

  // Whatever was on window.* immediately before we installed our shadows —
  // may be a third-party library's own wrapper (Zone.js, Sentry, etc.), not
  // necessarily the bare native. Saved on install, restored on remove, so a
  // library wrapper installed while the tab was visible survives a
  // hide→throttle→refocus cycle instead of being silently discarded.
  let savedSetTimeout, savedRAF, savedRIC;

  function installOverrides() {
    if (active) return;
    active = true;
    savedSetTimeout   = window.setTimeout;
    savedRAF          = window.requestAnimationFrame;
    savedRIC          = window.requestIdleCallback;
    window.setTimeout            = shadowedSetTimeout;
    window.requestAnimationFrame = shadowedRequestAnimationFrame;
    window.requestIdleCallback   = shadowedRequestIdleCallback;
  }

  // Only put a saved function back if the global is still OUR shadow. A page
  // library that wrapped it while we were installed (e.g. Zone.js loading in a
  // background tab) keeps its wrapper — it calls through to our shadow, which
  // passes straight to the native timer when visible/disabled. Restoring
  // unconditionally silently discarded that wrapper.
  function restoreIfOurs(name, shadow, saved) {
    if (window[name] === shadow) window[name] = saved;
  }

  function removeOverrides() {
    if (!active) return;
    active = false;
    restoreIfOurs('setTimeout',            shadowedSetTimeout,            savedSetTimeout);
    restoreIfOurs('requestAnimationFrame', shadowedRequestAnimationFrame, savedRAF);
    restoreIfOurs('requestIdleCallback',   shadowedRequestIdleCallback,   savedRIC);
  }

  // The CANCEL side (clearTimeout / cancelAnimationFrame / cancelIdleCallback /
  // clearInterval) has its own lifecycle. Queued work drains onto NEW native
  // ids while the page still holds our synthetic ids, so the page's cancel call
  // must reach our shadow even after the tab is visible again (or throttling
  // was turned off) — restoring the native cancel functions at that point made
  // clearTimeout(syntheticId) a silent no-op and the "cancelled" callback ran
  // anyway. So these install whenever throttling is on and stay installed until
  // no synthetic/remapped id is outstanding.
  let cancelOverridesActive = false;
  let savedClearTimeout, savedCAF, savedCIC, savedClearInterval;

  function installCancelOverrides() {
    if (cancelOverridesActive) return;
    cancelOverridesActive = true;
    savedClearTimeout  = window.clearTimeout;
    savedCAF           = window.cancelAnimationFrame;
    savedCIC           = window.cancelIdleCallback;
    savedClearInterval = window.clearInterval;
    window.clearTimeout         = shadowedClearTimeout;
    window.cancelAnimationFrame = shadowedCancelAnimationFrame;
    window.cancelIdleCallback   = shadowedCancelIdleCallback;
    window.clearInterval        = shadowedClearInterval;
  }

  function removeCancelOverrides() {
    if (!cancelOverridesActive) return;
    cancelOverridesActive = false;
    restoreIfOurs('clearTimeout',         shadowedClearTimeout,         savedClearTimeout);
    restoreIfOurs('cancelAnimationFrame', shadowedCancelAnimationFrame, savedCAF);
    restoreIfOurs('cancelIdleCallback',   shadowedCancelIdleCallback,   savedCIC);
    restoreIfOurs('clearInterval',        shadowedClearInterval,        savedClearInterval);
  }

  // Ids we don't own go to whatever cancel function was installed before us
  // (possibly a library wrapper such as Zone.js, which must see the call to
  // keep its own bookkeeping), falling back to the native one. The re-entrancy
  // guard stops a wrapper that itself delegates back to our shadow from looping.
  let inForwardCancel = false;
  function forwardCancel(saved, native, id) {
    if (saved && !inForwardCancel) {
      inForwardCancel = true;
      try { return _reflectApply(saved, window, [id]); } finally { inForwardCancel = false; }
    }
    return native(id);
  }

  // An interval is "remapped" when the id the page holds differs from its live
  // native id (drained from pendingIntervals, or paused+resumed) — only our
  // clearInterval shadow can stop it. A paused one (nativeId null) counts too.
  function hasRemappedIntervals() {
    for (const [key, entry] of mapEntries(activeIntervals)) {
      if (key !== entry.nativeId) return true;
    }
    return false;
  }

  function hasOutstandingIds() {
    return pendingTimers.size > 0 || rescheduledTimers.size > 0 ||
      pendingRaf.size > 0 || rescheduledRaf.size > 0 ||
      pendingIdleCallbacks.size > 0 || rescheduledIdleCallbacks.size > 0 ||
      pendingIntervals.size > 0 || hasRemappedIntervals();
  }

  function maybeReleaseCancelOverrides() {
    if (jsThrottleEnabled || !cancelOverridesActive) return;
    if (hasOutstandingIds()) return;
    removeCancelOverrides();
  }

  // Once throttling is off, an interval whose page-held id IS its live native
  // id needs no tracking — the native clearInterval stops it. Dropping it here
  // also keeps a later re-enable from "resuming" an interval the page already
  // cleared natively while our shadow wasn't installed.
  function forgetNativeIntervals() {
    for (const [key, entry] of _arrayFrom(mapEntries(activeIntervals))) {
      if (key === entry.nativeId) mapDelete(activeIntervals, key);
    }
  }

  // setInterval has a DIFFERENT install lifecycle than setTimeout/rAF/idle:
  // an already-running interval can only be paused/resumed (see
  // activeIntervals) if shadowedSetInterval is already installed at the
  // moment the page CREATES it — which may be while the tab is still visible
  // (installOverrides() above only installs while hidden). So it is
  // installed/removed whenever jsThrottleEnabled changes, independent of
  // visibility, while setTimeout/rAF/idle-callback keep the hidden-only gating
  // (they don't need pause/resume — a one-shot timer or frame callback just
  // runs to completion, or gets queued, same as before). clearInterval lives in
  // the cancel-side group above.
  let intervalOverridesActive = false;
  let savedSetInterval;

  function installIntervalOverrides() {
    if (intervalOverridesActive) return;
    intervalOverridesActive = true;
    savedSetInterval = window.setInterval;
    window.setInterval = shadowedSetInterval;
  }

  function removeIntervalOverrides() {
    if (!intervalOverridesActive) return;
    intervalOverridesActive = false;
    restoreIfOurs('setInterval', shadowedSetInterval, savedSetInterval);
  }

  // setTimeout/rAF/idle-callback overrides install only while throttling AND
  // hidden (mirrors the old applyThrottle/restoreOriginals-on-visibility
  // behavior — native timers when visible); setInterval installs/removes on
  // jsThrottleEnabled alone, independent of hidden (see
  // installIntervalOverrides above), and the cancel-side shadows stay until no
  // synthetic id is outstanding (see installCancelOverrides). Always drain any queued work once the
  // tab is visible again OR once throttling itself was just turned off —
  // previously queued timers stayed stranded in memory if the user disabled
  // the throttle feature while the tab was still hidden.
  function sync() {
    if (jsThrottleEnabled) {
      installIntervalOverrides();
      installCancelOverrides();
    } else {
      removeIntervalOverrides();
    }
    if (jsThrottleEnabled && isHidden()) {
      pauseActiveIntervals();
      installOverrides();
      startHiddenTick();
    } else {
      stopHiddenTick();
      removeOverrides();
      if (!isHidden() || !jsThrottleEnabled) {
        drainPendingTimers();
        drainPendingRaf();
        drainPendingIntervals();
        drainPendingIdleCallbacks();
        resumeActiveIntervals();
        if (!jsThrottleEnabled) forgetNativeIntervals();
      }
    }
    maybeReleaseCancelOverrides();
  }

  // #12 — capture setInterval from document_start, before the settings
  // round-trip (content script → SW → postMessage) lands. Otherwise an interval
  // the page creates in that window is never tracked and can't be paused when
  // the tab is hidden. clearInterval is installed with it so tracked entries
  // are removed on clear. The first message corrects this: if throttling is
  // off, sync() removes both and forgets the tracked native intervals.
  installIntervalOverrides();
  installCancelOverrides();

  document.addEventListener('visibilitychange', sync);

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || !_hasOwnProperty.call(d, '__ptfy') || d.__ptfy !== MSG_TAG) return;
    // An exempt (audible) tab is treated exactly like throttling-off: sync()
    // drains every queue and resumes paused intervals.
    jsThrottleEnabled = _hasOwnProperty.call(d, 'jsThrottleEnabled') && !!d.jsThrottleEnabled &&
      !(_hasOwnProperty.call(d, 'exempt') && d.exempt);
    sync();
  });
})();
