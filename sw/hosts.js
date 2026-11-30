// Hostname validation and whitelist matching.

import { normalizeHost } from '../lib/formatters.js';

// QUALITY-03 — normalizeHost is imported from lib/formatters.js (the SW is a
// `type: module` worker and already imports other lib modules), so the duplicate
// local copy is gone.

export function isHostWhitelisted(hostname, whitelist) {
  const host = normalizeHost(hostname);
  return (whitelist || []).some(d => {
    const dn = normalizeHost(d);
    return host === dn || host.endsWith('.' + dn);
  });
}

// ---------- DNR — validation + builders ----------

// Hostname shape: dot-separated labels of [a-z0-9-], no leading/trailing hyphen.
// Dots optional so single-label local names (localhost) pass too.
export const HOST_LABELS_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
export const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function isValidInitiatorDomain(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  if (!h || h.length > 253) return false;
  if (h === '::1') return true;
  // Charset check BEFORE the local-name shortcuts below — those used to accept
  // anything ending in .local/.lan (spaces, '/', '*'), which then produced
  // invalid DNR rules and contentSettings patterns.
  if (!HOST_LABELS_RE.test(h)) return false;
  // QA-14 — accept local development hosts so Raspberry Pi (and other) users can
  // whitelist / manage settings for their own servers. These previously failed
  // the public-domain regex and were silently dropped, so the popup briefly showed
  // them whitelisted and then reverted.
  if (h === 'localhost') return true;
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.localhost')) return true;
  if (IPV4_RE.test(h)) {
    const o = h.split('.').map(Number);
    if (o.some(n => n > 255)) return false;
    if (o[0] === 127) return true;                                 // loopback
    if (o[0] === 10) return true;                                  // RFC-1918
    if (o[0] === 192 && o[1] === 168) return true;                 // RFC-1918
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;     // RFC-1918
    return false; // bare public IPs rejected
  }
  // Public domains: at least one dot + a 2+ char alphanumeric TLD.
  if (!h.includes('.')) return false;
  // [a-z0-9-]{2,} (not just [a-z]{2,}) so Punycode/IDN TLDs like .xn--p1ai are
  // accepted rather than silently rejected.
  if (!/\.[a-z0-9-]{2,}$/.test(h)) return false;
  return true;
}

// QA-14 — Chrome's DNR initiatorDomains matches hostnames; bare IP literals are
// not reliably matchable there. We still accept local IPs for whitelist / potato /
// boost bookkeeping (so settings persist and the content layer + contentSettings
// exemptions apply via isHostWhitelisted), but skip emitting DNR allow-rules for
// them. Hostname-form locals (localhost, *.local) are fine for DNR.
export function isDnrInitiatorDomain(host) {
  if (!isValidInitiatorDomain(host)) return false;
  const h = host.trim().toLowerCase();
  if (h === '::1') return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) return false;
  return true;
}
