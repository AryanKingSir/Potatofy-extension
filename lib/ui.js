// Small DOM helpers shared by the popup, options and onboarding pages.
// No innerHTML anywhere: every node is built with createElement/textContent.

import { FEATURES } from './features.js';
import { isEmptySiteRule } from './site-rules.js';

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

let toastTimer = null;
let toastFadeTimer = null;
export function showToast(msg) {
  let node = document.querySelector('.toast');
  if (!node) {
    node = el('div', { class: 'toast', role: 'status' });
    document.body.appendChild(node);
  }
  node.classList.remove('fade-out', 'toast-animate-in');
  void node.offsetWidth; // restart the entrance animation when reusing the node
  node.classList.add('toast-animate-in');
  node.textContent = msg;
  clearTimeout(toastTimer);
  clearTimeout(toastFadeTimer);
  toastTimer = setTimeout(() => {
    node.classList.add('fade-out');
    toastFadeTimer = setTimeout(() => node.remove(), 200);
  }, 3000);
}

let segSeq = 0;
// A row of mutually exclusive choices built from native radio inputs.
// options: [{ value, label }]; onChange(value) fires on user selection.
export function segmented({ label, options, value, onChange, small = false }) {
  const name = `seg-${++segSeq}`;
  const group = el('div', { class: 'seg' + (small ? ' seg--small' : ''), role: 'radiogroup', 'aria-label': label });
  for (const opt of options) {
    const input = el('input', { type: 'radio', name, value: opt.value });
    input.checked = opt.value === value;
    input.addEventListener('change', () => { if (input.checked) onChange(opt.value); });
    group.append(el('label', { class: 'seg-opt', 'data-value': opt.value }, input, el('span', { text: opt.label })));
  }
  return group;
}

export function setSegmentedValue(group, value) {
  for (const input of group.querySelectorAll('input[type=radio]')) input.checked = input.value === value;
}

// A labelled on/off switch (same markup as the popup's toggles).
export function switchRow({ id, name, desc, checked, onChange, extra }) {
  const input = el('input', { type: 'checkbox', id });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked, input));
  return el('div', { class: 'popup-toggle' },
    el('div', { class: 'popup-toggle-text' },
      el('label', { for: id, text: name }),
      desc ? el('p', { text: desc }) : null,
      extra || null),
    el('label', { class: 'sw-wrap' }, input, el('span', { class: 'sw' })));
}

const TRI = [
  { value: 'default', label: 'Default' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

// Number of things a site rule changes (for "Site settings (n)").
export function siteRuleChangeCount(rule) {
  if (!rule) return 0;
  return Object.keys(rule.overrides || {}).length + (rule.jsBlocked ? 1 : 0) + (rule.imagesBlocked ? 1 : 0);
}

// Editor for one site's overrides. `rule` is the host's own stored rule;
// `globals` the current settings (to show what Default means). onSave(rule)
// receives the complete next rule (or null when nothing is left).
export function siteRuleEditor({ host, rule, globals, onSave }) {
  const current = structuredClone(rule || {});
  const save = () => onSave(isEmptySiteRule(current) ? null : structuredClone(current));
  const rows = [];
  for (const f of FEATURES.filter(x => x.site)) {
    const ov = current.overrides && f.key in current.overrides ? current.overrides[f.key] : undefined;
    const value = ov === undefined ? 'default' : ov ? 'on' : 'off';
    const def = globals[f.key] ? 'on' : 'off';
    rows.push(el('div', { class: 'site-rule-row' },
      el('div', { class: 'site-rule-name' },
        el('span', { text: f.name }),
        el('small', { text: `Default is ${def}` })),
      segmented({
        label: `${f.name} on ${host}`, options: TRI, value, small: true,
        onChange: (v) => {
          current.overrides = { ...(current.overrides || {}) };
          if (v === 'default') delete current.overrides[f.key];
          else current.overrides[f.key] = v === 'on';
          if (!Object.keys(current.overrides).length) delete current.overrides;
          save();
        },
      })));
  }
  const flag = (key, name, desc) => switchRow({
    id: `${key}-${++segSeq}`, name, desc, checked: !!current[key],
    onChange: (on) => { if (on) current[key] = true; else delete current[key]; save(); },
  });
  return el('div', { class: 'site-rule-editor' },
    ...rows,
    flag('jsBlocked', 'Block JavaScript', 'Applies from the next page load.'),
    flag('imagesBlocked', 'Block images', 'Applies from the next page load.'));
}
