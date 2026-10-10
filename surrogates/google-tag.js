// Potatofy — no-op stand-in for Google Tag Manager (gtm.js) and gtag.js.
//
// The static rules block GTM as a tracker, but some sites gate a link click or
// form submit on a tag callback (dataLayer.push({ eventCallback }) or
// gtag('event', name, { event_callback })) and never navigate when the real
// script is missing. DNR redirects those script requests here instead, so the
// callbacks still fire while nothing is collected or sent.
(function () {
  'use strict';

  function fire(cb) {
    if (typeof cb === 'function') {
      try { setTimeout(cb, 0); } catch (e) {}
    }
  }

  function handle(entry) {
    if (!entry || typeof entry !== 'object') return;
    // GTM: dataLayer.push({ event: 'x', eventCallback: fn })
    fire(entry.eventCallback);
    // gtag: pushes its `arguments` object — ('event', name, { event_callback })
    const params = entry[2];
    if (params && typeof params === 'object') fire(params.event_callback);
  }

  const dl = Array.isArray(window.dataLayer) ? window.dataLayer : (window.dataLayer = []);
  // gtm.js and gtag.js can both load on one page; only wrap once so callbacks
  // don't fire twice (a push already replaced means we, or something else, did).
  if (dl.push === Array.prototype.push) {
    dl.forEach(handle);
    const push = dl.push;
    dl.push = function () {
      for (let i = 0; i < arguments.length; i++) handle(arguments[i]);
      return push.apply(dl, arguments);
    };
  }

  window.google_tag_manager = window.google_tag_manager || {};
})();
