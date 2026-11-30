// Potatofy — no-op stand-in for Google Analytics (analytics.js).
//
// Same idea as google-tag.js: the real script is blocked as a tracker, but pages
// that wait on ga('send', ..., { hitCallback }) or a ga(readyCallback) before
// navigating would otherwise hang. Nothing is collected or sent.
(function () {
  'use strict';

  const name = window.GoogleAnalyticsObject || 'ga';
  const prev = window[name];
  const queued = prev && Array.isArray(prev.q) ? prev.q : [];

  function noop() {}
  const tracker = { get: noop, set: noop, send: noop };

  function ga() {
    const args = arguments;
    if (typeof args[0] === 'function') {
      // ga(function (tracker) { ... }) — ready callback.
      const cb = args[0];
      setTimeout(function () { try { cb(tracker); } catch (e) {} }, 0);
      return;
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a && typeof a === 'object' && typeof a.hitCallback === 'function') {
        setTimeout(a.hitCallback, 0);
      }
    }
  }
  ga.create = function () { return tracker; };
  ga.getByName = function () { return tracker; };
  ga.getAll = function () { return [tracker]; };
  ga.remove = noop;
  ga.loaded = true;

  window[name] = ga;
  for (const args of queued) {
    try { ga.apply(null, args); } catch (e) {}
  }
})();
