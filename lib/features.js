// What each feature is called and does, in the user's words. Shared by the
// options page (global toggles) and the popup (per-site settings), so a
// feature has the same name everywhere.
//
// `site: true` = can be switched on/off for one site (lib/site-rules.js).

export const FEATURE_GROUPS = [
  { id: 'standard', name: 'Standard', blurb: 'Safe on almost every site.' },
  { id: 'max', name: 'Maximum savings', blurb: 'Bigger savings. Some sites may break; switch the feature off for that site if one does.' },
  { id: 'tabs', name: 'Tabs and memory', blurb: 'When Potatofy unloads tabs you aren\'t using.' },
];

export const FEATURES = [
  { key: 'blockingEnabled', group: 'standard', site: true,
    name: 'Block trackers and ads', desc: 'Stops known analytics, ad and web-font requests before they load.' },
  { key: 'jsThrottleEnabled', group: 'standard', site: true,
    name: 'Freeze background JavaScript', desc: 'Runs timers in hidden tabs once a minute instead of constantly. Tabs playing audio are left alone.' },
  { key: 'imageLazyEnabled', group: 'standard', site: true,
    name: 'Load images when needed', desc: 'Images below the fold load as you scroll to them.' },
  { key: 'animationKillEnabled', group: 'standard', site: true,
    name: 'Turn off animations', desc: 'Skips CSS animations and transitions straight to their end.' },
  { key: 'autoplayKillEnabled', group: 'standard', site: true,
    name: 'Stop autoplaying media', desc: 'Videos and audio wait for you to press play.' },
  { key: 'prefetchStripEnabled', group: 'standard', site: true,
    name: 'Skip prefetching', desc: 'Pages can\'t download links you haven\'t clicked yet.' },
  { key: 'videoPauseEnabled', group: 'standard', site: true,
    name: 'Pause videos in hidden tabs', desc: 'Silent videos pause when you switch away. Anything you can hear keeps playing.' },

  { key: 'thirdPartyScriptBlockEnabled', group: 'max', site: true,
    name: 'Block other sites\' scripts', desc: 'Only the site\'s own scripts run. Payment, login and video embeds may stop working.' },
  { key: 'foregroundPotatoEnabled', group: 'max', site: true,
    name: 'Block other sites\' images', desc: 'Only the site\'s own images load.' },
  { key: 'siteKillersEnabled', group: 'max', site: true,
    name: 'Hide heavy page sections', desc: 'Hides recommendation feeds, comments and sidebars on YouTube, Reddit, X and others.' },
  { key: 'videoPreloadNoneEnabled', group: 'max', site: true,
    name: 'Don\'t preload videos', desc: 'A video downloads nothing until you press play.' },
  { key: 'imageLowQualityEnabled', group: 'max', site: true,
    name: 'Low-resolution images', desc: 'Picks the smallest version of each image. Looks soft on high-resolution screens.' },

  { key: 'tabSuspendEnabled', group: 'tabs', site: true,
    name: 'Unload idle tabs', desc: 'Tabs you haven\'t looked at for a while are unloaded and reload when you return. Tabs with unsent typing are kept.' },
  { key: 'memoryPressureEnabled', group: 'tabs', site: false,
    name: 'Unload tabs when memory runs low', desc: 'When free memory drops below the limit, the longest-idle tabs are unloaded first.' },
];

export const FEATURE_BY_KEY = Object.fromEntries(FEATURES.map(f => [f.key, f]));

export const PRESET_INFO = {
  light: { name: 'Light', desc: 'Blocking, tab unloading and background freezing. Every site looks normal.' },
  balanced: { name: 'Balanced', desc: 'Everything that rarely breaks a site. The recommended choice.' },
  max: { name: 'Max', desc: 'Everything, including blocking other sites\' scripts and images. Some sites will need a per-site exception.' },
  custom: { name: 'Custom', desc: 'Your own mix of features.' },
};
