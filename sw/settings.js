// Settings storage (local, optional cloud sync) and validation.

import { DEFAULT_SETTINGS, ALLOWED_THRESHOLDS, ALLOWED_PRESSURE_MB } from '../lib/defaults.js';
import { normalizeHost } from '../lib/formatters.js';
import { SITE_OVERRIDE_KEYS, isEmptySiteRule } from '../lib/site-rules.js';
import { BOOLEAN_SETTING_KEYS, MAX_PAUSED_SITES, MAX_SITE_RULES, SETTINGS_SCHEMA_VERSION } from './constants.js';
import { isValidInitiatorDomain } from './hosts.js';
import { withLock } from './state.js';

// ---------- Storage abstraction (R9) ----------
// Source of truth for settings is always chrome.storage.local. When the user
// opts into useCloudSync, we mirror to chrome.storage.sync as a backup, but
// never read from it during normal operation.

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  // A pre-2.0 blob (whitelist/potatoSites, no schemaVersion) can still be in
  // storage when the worker wakes after an update and handles an event before
  // bootstrap() has rewritten it — convert it on read.
  if (settings && settings.schemaVersion !== SETTINGS_SCHEMA_VERSION) return validateSettings(settings);
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // The shallow spread above shares the nested siteRules objects with the
  // stored value — deep-clone so callers mutating the returned settings can't
  // corrupt storage-backed state before it's written back.
  merged.siteRules = structuredClone(merged.siteRules || {});
  return merged;
}

// PRECONDITION: caller must already hold withLock('settings'). This is the body
// of saveSettings without the lock, so a read-modify-write caller (QA-02, e.g.
// setPotatoSite) can do its read, mutation, and this write inside ONE lock
// acquisition without deadlocking on a re-entrant nested withLock('settings').
export async function saveSettingsLocked(settings) {
  // Read the previous value first so the sync purge below only runs when the
  // user actually turns cloud sync OFF on this device (see the else branch).
  const { settings: prevSettings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings });
  if (settings.useCloudSync) {
    // Privacy default: ship only feature toggles + numeric thresholds. Site
    // rules describe browsing habits and stay local unless the user
    // explicitly opts in via syncHostsToCloud.
    const syncPayload = { ...settings };
    if (!settings.syncHostsToCloud) {
      // 1.1.3 — actively purge host data that pre-existed the opt-out.
      // Without this, previously-synced site rules linger on Google's
      // servers and can be re-imported on a fresh device via
      // migrateLegacySync (Sec.HIGH.4). The write below already replaces the
      // whole `settings` key with a host-free payload, so that alone
      // guarantees the purge — no need to separately read+clean+write first.
      delete syncPayload.siteRules;
    }
    // 1.1.3 — chrome.storage.sync enforces an 8KB-per-item quota. A large
    // siteRules payload can silently exceed it; detect that before
    // writing and drop the host data (falling back to the toggles-only payload)
    // instead of letting the whole write reject into a swallowed, invisible
    // failure. Also log so a still-oversized payload's failure isn't silent.
    const quota = chrome.storage.sync.QUOTA_BYTES_PER_ITEM || 8192;
    if (JSON.stringify(syncPayload).length > quota && syncPayload.siteRules) {
      console.warn('[Potatofy] cloud sync payload exceeds quota; omitting host data');
      delete syncPayload.siteRules;
    }
    try {
      await chrome.storage.sync.set({ settings: syncPayload });
    } catch (e) {
      console.warn('[Potatofy] cloud sync write failed:', e && e.message ? e.message : e);
    }
  } else if (prevSettings && prevSettings.useCloudSync) {
    // useCloudSync just turned off — wipe the sync area so nothing lives on
    // Google's servers. Opting out IS the consent; no confirmation prompt.
    // Only on the on→off transition: chrome.storage.sync is shared by every
    // device on the profile, so clearing it on every save of a device that
    // simply never enabled sync (the default) wiped the copy another device
    // had opted into.
    try { await chrome.storage.sync.clear(); } catch (e) {}
  }
}

export async function saveSettings(settings) {
  // 1.1.3 — serialize the local + sync writes so two rapid UPDATE_SETTINGS
  // calls cannot interleave their sync writes and leave the sync store with
  // a stale older value (Sec.MEDIUM.11).
  return withLock('settings', () => saveSettingsLocked(settings));
}

export async function migrateLegacySync() {
  const local = await chrome.storage.local.get('settings');
  if (local.settings) return;
  try {
    const sync = await chrome.storage.sync.get('settings');
    if (sync.settings) {
      // Import as a starting point, with cloud sync off on this device until the
      // user opts in here too. The sync copy is left alone: it belongs to the
      // device(s) that opted in (it's shared across the profile), and deleting
      // it here silently destroyed their backup. Host data only exists in it if
      // that device opted into syncHostsToCloud; turning sync off there purges it.
      const validated = validateSettings({ ...sync.settings, useCloudSync: false });
      await chrome.storage.local.set({ settings: validated });
    }
  } catch (e) {
    console.warn('[Potatofy] migrateLegacySync failed:', e && e.message ? e.message : e);
  }
}

// ---------- Settings validation ----------
// Single boundary check. Used by every storage-writing path so malformed
// inputs (compromised sync, buggy popup, hypothetical future content-script
// sender) can't poison stored state with wrong-shaped fields.

export function validateSettings(raw) {
  const out = { ...DEFAULT_SETTINGS };
  out.siteRules = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const k of BOOLEAN_SETTING_KEYS) {
    if (typeof raw[k] === 'boolean') out[k] = raw[k];
  }
  const idleN = Number(raw.idleThresholdMinutes);
  if (ALLOWED_THRESHOLDS.includes(idleN)) out.idleThresholdMinutes = idleN;
  const pressureN = Number(raw.memoryPressureThresholdMB);
  if (ALLOWED_PRESSURE_MB.includes(pressureN)) out.memoryPressureThresholdMB = pressureN;

  const rules = Object.create(null);
  // Hosts are stored normalized (lowercase, trimmed, no www.) — DNR rejects
  // uppercase domains, and the site-rule lookups normalize too.
  const ruleFor = (host) => {
    const key = normalizeHost(host);
    if (!isValidInitiatorDomain(key)) return null;
    if (!rules[key]) rules[key] = {};
    return rules[key];
  };

  if (isPlainMap(raw.siteRules)) {
    for (const [host, r] of Object.entries(raw.siteRules)) {
      if (!isPlainMap(r)) continue;
      const rule = ruleFor(host);
      if (!rule) continue;
      if (r.paused === true) rule.paused = true;
      if (r.jsBlocked === true) rule.jsBlocked = true;
      if (r.imagesBlocked === true) rule.imagesBlocked = true;
      if (isPlainMap(r.overrides)) {
        for (const k of SITE_OVERRIDE_KEYS) {
          if (typeof r.overrides[k] === 'boolean') {
            if (!rule.overrides) rule.overrides = {};
            rule.overrides[k] = r.overrides[k];
          }
        }
      }
    }
  }

  // Pre-2.0 fields. Stored 1.x settings are converted through here, and a
  // caller still sending them (older diagnostics, synced data from a 1.x
  // device) keeps 1.x meaning: the list it sends is the complete set of
  // whitelisted / potato-mode hosts.
  if (Array.isArray(raw.whitelist)) {
    for (const rule of Object.values(rules)) delete rule.paused;
    for (const h of raw.whitelist) {
      if (typeof h !== 'string') continue;
      const rule = ruleFor(h);
      if (rule) rule.paused = true;
    }
  }
  if (isPlainMap(raw.potatoSites)) {
    for (const rule of Object.values(rules)) { delete rule.jsBlocked; delete rule.imagesBlocked; }
    for (const [h, v] of Object.entries(raw.potatoSites)) {
      if (!isPlainMap(v)) continue;
      const rule = ruleFor(h);
      if (!rule) continue;
      if (v.js) rule.jsBlocked = true;
      if (v.img) rule.imagesBlocked = true;
    }
  }

  // Drop empty rules; cap the total, and the paused count at what the
  // per-host DNR id range can hold.
  let paused = 0;
  for (const [host, rule] of Object.entries(rules)) {
    if (rule.paused && ++paused > MAX_PAUSED_SITES) delete rule.paused;
    if (isEmptySiteRule(rule)) continue;
    if (Object.keys(out.siteRules).length >= MAX_SITE_RULES) break;
    out.siteRules[host] = rule;
  }
  return out;
}

// Plain object or null-prototype map — both are pollution-safe. Anything else
// (arrays, Proxies with exotic prototypes, class instances) is rejected.
function isPlainMap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
