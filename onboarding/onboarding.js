import { applyPreset, detectPreset, suggestPreset, PRESET_NAMES } from '../lib/presets.js';
import { PRESET_INFO } from '../lib/features.js';
import { el, showToast } from '../lib/ui.js';

const $ = (id) => document.getElementById(id);
const mode = new URLSearchParams(location.search).get('mode') === 'update' ? 'update' : 'install';
const KEEP = 'keep';

let settings = null;
let choice = null;

function choiceCard(value, name, desc) {
  const input = el('input', { type: 'radio', name: 'preset', value, class: 'visually-hidden' });
  input.checked = value === choice;
  input.addEventListener('change', () => { if (input.checked) choice = value; });
  return el('label', { class: 'choice' },
    input,
    el('span', { class: 'choice-name', text: name }),
    el('span', { class: 'choice-desc', text: desc }));
}

function renderChoices() {
  const box = $('preset-choices');
  box.replaceChildren();
  if (mode === 'update') {
    box.append(choiceCard(KEEP, 'Keep my settings', 'Everything stays as you had it in 1.x.'));
  }
  for (const name of PRESET_NAMES) {
    box.append(choiceCard(name, PRESET_INFO[name].name, PRESET_INFO[name].desc));
  }
}

async function init() {
  const [s, stats] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }),
    chrome.runtime.sendMessage({ type: 'GET_STATS' }).catch(() => null),
  ]);
  settings = s.settings;
  const current = detectPreset(settings);
  const capacityMB = stats && stats.deviceCapacityMB;
  const gb = capacityMB ? Math.round(capacityMB / 1024) : null;

  if (mode === 'update') {
    document.title = 'What\'s new in Potatofy';
    $('title').replaceChildren('Potato', el('em', { text: 'fy' }), ' 2.0');
    $('lead').textContent = 'Your settings and site list came across unchanged.';
    $('whats-new').hidden = false;
    $('preset-hint').textContent = 'Presets are new. Keep your current setup, or try one.';
    choice = current === 'custom' ? KEEP : current;
  } else {
    $('lead').textContent = 'It\'s already saving memory and data. Nothing else to set up.';
    const suggested = suggestPreset(capacityMB);
    $('preset-hint').textContent = gb
      ? `This computer has about ${gb} GB of memory, so Potatofy started with ${PRESET_INFO[suggested].name}. You can change it here or later in the popup.`
      : `Potatofy started with ${PRESET_INFO[current === 'custom' ? 'balanced' : current].name}. You can change it here or later in the popup.`;
    choice = current === 'custom' ? suggested : current;
  }
  renderChoices();
}

$('done-btn').addEventListener('click', async () => {
  const btn = $('done-btn');
  btn.disabled = true;
  try {
    if (choice && choice !== KEEP && choice !== detectPreset(settings)) {
      const reply = await chrome.runtime.sendMessage({
        type: 'UPDATE_SETTINGS', settings: { ...applyPreset(settings, choice), siteRules: undefined },
      });
      if (!reply || !reply.ok) throw new Error('save failed');
    }
    await chrome.storage.local.set({ privacyAccepted: true });
    const tab = await chrome.tabs.getCurrent();
    if (tab) await chrome.tabs.remove(tab.id);
    else window.close();
  } catch (e) {
    btn.disabled = false;
    showToast('Couldn\'t save your choice. Try again.');
  }
});

$('options-btn').addEventListener('click', () => chrome.runtime.openOptionsPage());

init().catch(() => showToast('Couldn\'t load your settings. Reload this page.'));
