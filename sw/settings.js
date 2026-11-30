// Settings storage (local, optional cloud sync) and validation.

import { DEFAULT_SETTINGS, ALLOWED_THRESHOLDS, ALLOWED_PRESSURE_MB } from '../lib/defaults.js';
import { normalizeHost } from '../lib/formatters.js';
import { BOOLEAN_SETTING_KEYS, MAX_WHITELIST, MAX_POTATO_SITES } from './constants.js';
import { isValidInitiatorDomain } from './hosts.js';
import { withLock } from './state.js';

// ---------- Storage abstraction (R9) ----------
// Source of truth for settings is always chrome.storage.local. When the user
// opts into useCloudSync, we mirror to chrome.storage.sync as a backup, but
// never read from it during normal operation.

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // Shallow-spread above still shares the nested potatoSites object with the
  // stored value — clone it so callers mutating the returned settings can't
  // corrupt storage-backed state before it's written back.
  merged.potatoSites = { ...(merged.potatoSites || {}) };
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
    // Privacy default: ship only feature toggles + numeric thresholds. The
    // whitelist and per-site potato map describe browsing habits and stay
    // local unless the user explicitly opts in via syncHostsToCloud.
    const syncPayload = { ...settings };
    if (!settings.syncHostsToCloud) {
      // 1.1.3 — actively purge host data that pre-existed the opt-out.
      // Without this, a previously-synced whitelist lingers on Google's
      // servers and can be re-imported on a fresh device via
      // migrateLegacySync (Sec.HIGH.4). The write below already replaces the
      // whole `settings` key with a host-free payload, so that alone
      // guarantees the purge — no need to separately read+clean+write first.
      delete syncPayload.whitelist;
      delete syncPayload.potatoSites;
    }
    // 1.1.3 — chrome.storage.sync enforces an 8KB-per-item quota. A large
    // whitelist/potatoSites payload can silently exceed it; detect that before
    // writing and drop the host data (falling back to the toggles-only payload)
    // instead of letting the whole write reject into a swallowed, invisible
    // failure. Also log so a still-oversized payload's failure isn't silent.
    const quota = chrome.storage.sync.QUOTA_BYTES_PER_ITEM || 8192;
    if (JSON.stringify(syncPayload).length > quota && (syncPayload.whitelist || syncPayload.potatoSites)) {
      console.warn('[Potatofy] cloud sync payload exceeds quota; omitting host data');
      delete syncPayload.whitelist;
      delete syncPayload.potatoSites;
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
  if (!raw || typeof raw !== 'object') return out;
  for (const k of BOOLEAN_SETTING_KEYS) {
    if (typeof raw[k] === 'boolean') out[k] = raw[k];
  }
  const idleN = Number(raw.idleThresholdMinutes);
  if (ALLOWED_THRESHOLDS.includes(idleN)) out.idleThresholdMinutes = idleN;
  const pressureN = Number(raw.memoryPressureThresholdMB);
  if (ALLOWED_PRESSURE_MB.includes(pressureN)) out.memoryPressureThresholdMB = pressureN;
  if (Array.isArray(raw.whitelist)) {
    // Store entries normalized (lowercase, trimmed, no www.) and deduped. The
    // DNR allow-rules use the stored string verbatim, while isHostWhitelisted
    // normalizes — a raw legacy/synced "WWW.Example.com " made the two disagree
    // (and DNR rejects uppercase domains outright).
    const hosts = raw.whitelist
      .filter(h => typeof h === 'string')
      .map(normalizeHost)
      .filter(isValidInitiatorDomain);
    out.whitelist = [...new Set(hosts)].slice(0, MAX_WHITELIST);
  }
  // 1.1.3 — explicit Object.prototype check guards against prototype-pollution
  // sources that aren't plain literals (Proxy, Object.create(null), modified
  // prototypes from a compromised parse path). Output uses Object.create(null)
  // so even a future bug here cannot pollute Object.prototype downstream.
  // M-5 — accept both a plain-object and a null-prototype map. The validator's
  // own output uses Object.create(null); requiring exactly Object.prototype
  // meant a re-validation of that output (same SW lifetime) would silently wipe
  // every per-site override. null and Object.prototype are both pollution-safe.
  const potatoProto = raw.potatoSites && typeof raw.potatoSites === 'object'
    ? Object.getPrototypeOf(raw.potatoSites)
    : false;
  if (
    raw.potatoSites &&
    typeof raw.potatoSites === 'object' &&
    !Array.isArray(raw.potatoSites) &&
    (potatoProto === Object.prototype || potatoProto === null)
  ) {
    const sites = Object.create(null);
    for (const [k, v] of Object.entries(raw.potatoSites)) {
      if (Object.keys(sites).length >= MAX_POTATO_SITES) break;
      // LOGIC-02 — store keys normalized (lowercase, no www.) so they match the
      // normalized lookups in setPotatoSite instead of creating a duplicate entry.
      const key = normalizeHost(k);
      if (isValidInitiatorDomain(key) && v && typeof v === 'object' && !Array.isArray(v)) {
        sites[key] = { js: !!v.js, img: !!v.img };
      }
    }
    out.potatoSites = sites;
  }
  return out;
}
