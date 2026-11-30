// Presets: named bundles of feature toggles and thresholds. The active preset is
// never stored — detectPreset() derives it from the settings, so any manual
// change shows as 'custom' and the two can't drift apart.

export const PRESET_KEYS = [
  'blockingEnabled', 'tabSuspendEnabled', 'idleThresholdMinutes',
  'memoryPressureEnabled', 'memoryPressureThresholdMB',
  'jsThrottleEnabled', 'animationKillEnabled', 'imageLazyEnabled', 'imageLowQualityEnabled',
  'autoplayKillEnabled', 'videoPauseEnabled', 'videoPreloadNoneEnabled', 'prefetchStripEnabled',
  'thirdPartyScriptBlockEnabled', 'foregroundPotatoEnabled', 'siteKillersEnabled',
];

const BALANCED = {
  blockingEnabled: true,
  tabSuspendEnabled: true,
  idleThresholdMinutes: 5,
  memoryPressureEnabled: true,
  memoryPressureThresholdMB: 500,
  jsThrottleEnabled: true,
  animationKillEnabled: true,
  imageLazyEnabled: true,
  imageLowQualityEnabled: false,
  autoplayKillEnabled: true,
  videoPauseEnabled: true,
  videoPreloadNoneEnabled: true,
  prefetchStripEnabled: true,
  thirdPartyScriptBlockEnabled: false,
  foregroundPotatoEnabled: false,
  siteKillersEnabled: true,
};

export const PRESETS = Object.freeze({
  // Safe on any site: blocking, suspension, background throttling, loading hints.
  light: Object.freeze({
    ...BALANCED,
    idleThresholdMinutes: 15,
    animationKillEnabled: false,
    videoPauseEnabled: false,
    videoPreloadNoneEnabled: false,
    siteKillersEnabled: false,
  }),
  balanced: Object.freeze({ ...BALANCED }),
  // Everything, including the site-breaking 3rd-party blocks.
  max: Object.freeze({
    ...BALANCED,
    idleThresholdMinutes: 3,
    imageLowQualityEnabled: true,
    thirdPartyScriptBlockEnabled: true,
    foregroundPotatoEnabled: true,
  }),
});

export const PRESET_NAMES = ['light', 'balanced', 'max'];

export function applyPreset(settings, name) {
  const p = PRESETS[name];
  if (!p) throw new Error(`unknown preset: ${name}`);
  return { ...settings, ...p };
}

export function detectPreset(settings) {
  for (const name of PRESET_NAMES) {
    const p = PRESETS[name];
    if (PRESET_KEYS.every(k => settings[k] === p[k])) return name;
  }
  return 'custom';
}

// Device RAM → suggested preset. chrome.system.memory reports a little under
// the nominal size (a "4 GB" Pi shows ~3.7 GB), so the cut-offs sit halfway
// to the next common size.
export function suggestPreset(capacityMB) {
  const mb = Number(capacityMB);
  if (!Number.isFinite(mb) || mb <= 0) return 'balanced';
  if (mb <= 4.5 * 1024) return 'max';
  if (mb <= 8.5 * 1024) return 'balanced';
  return 'light';
}
