import { BROWSER_SETTINGS, type BrowserSettings, type Setting } from './browsersettings';
import { html, raw, type Raw } from './views';

const optLabel = (s: Setting, value: string | number) =>
  s.kind === 'choice'
    ? (s.options?.find((o) => o.value === String(value))?.label ?? String(value))
    : s.kind === 'seconds'
      ? `${value} s`
      : String(value);

/** What applies when nothing is chosen at this level, in words: the team's default, or the built-in one. */
const inherited = (s: Setting, team: BrowserSettings | null | undefined) => {
  const v = team?.[s.key] ?? s.builtIn;
  return v === '' ? 'not set' : optLabel(s, v);
};

/** The settings in the groups the panel shows them in, each with what it is for. */
export const SETTING_GROUPS: {
  id: string;
  title: string;
  about: string;
  icon: string;
  keys: string[];
}[] = [
  {
    id: 'browser',
    title: 'Browser and device',
    about: 'The engine the test runs in, and how the browser presents itself to the site.',
    icon: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M3 8h18M7 6h.01M10 6h.01"/>',
    keys: [
      'pw_browser',
      'pw_locale',
      'pw_timezone',
      'pw_color_scheme',
      'pw_user_agent',
      'pw_geolocation',
    ],
  },
  {
    id: 'evidence',
    title: 'What each run keeps',
    about: 'Video, trace and pictures. The screenshot of a failure is always kept.',
    icon: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/>',
    keys: ['pw_screenshots', 'pw_filmstrip', 'pw_video', 'pw_trace'],
  },
  {
    id: 'time',
    title: 'Time limits',
    about: 'How long the whole test, one action, a page load and a check may take.',
    icon: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/>',
    keys: ['pw_timeout_test', 'pw_timeout_action', 'pw_timeout_navigation', 'pw_timeout_expect'],
  },
  {
    id: 'network',
    title: 'Network and proxy',
    about: 'How the browser reaches sites. The proxy and PAC file are used for recording too.',
    icon: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    keys: [
      'pw_proxy',
      'pw_proxy_pac',
      'pw_proxy_auth',
      'pw_proxy_bypass',
      'pw_network',
      'pw_block',
      'pw_hosts',
    ],
  },
  {
    id: 'identity',
    title: 'Sign-in and headers',
    about: 'What the browser sends: extra headers, a sign-in box’s answer, a client certificate.',
    icon: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    keys: ['pw_headers', 'pw_http_credentials', 'pw_client_cert', 'pw_client_key'],
  },
];

const BY_KEY = new Map(BROWSER_SETTINGS.map((s) => [s.key, s]));

/** A choice with a few short options reads best as a row of pills; a long list stays a drop-down. */
const asPills = (s: Setting) =>
  s.kind === 'choice' &&
  (s.options ?? []).length <= 4 &&
  (s.options ?? []).reduce((n, o) => n + o.label.length, 0) <= 70;

/**
 * The choices for how a browser test runs, in groups. On a check each one starts at "same as the team" and shows what that is; on the team's page
 * each starts at the built-in value. Leaving one alone means "not set here", so a later change of the default reaches every check that did not choose.
 * Every row says whether it is set here or inherited, and what the inherited value is; Reset clears it.
 */
export function browserSettingsFields(
  values: BrowserSettings,
  o: { prefix: string; team?: BrowserSettings | null; scope: 'check' | 'team' },
): Raw {
  const placed = new Set(SETTING_GROUPS.flatMap((g) => g.keys));
  const rest = BROWSER_SETTINGS.filter((s) => !placed.has(s.key)).map((s) => s.key);
  const groups = rest.length
    ? [
        ...SETTING_GROUPS,
        {
          id: 'more',
          title: 'More',
          about: '',
          icon: '<circle cx="12" cy="12" r="1"/>',
          keys: rest,
        },
      ]
    : SETTING_GROUPS;
  const from = o.scope === 'check' ? 'Team' : 'Built-in';
  return html`<div class="pwsets" data-pwsets data-scope="${o.scope}">${groups.map((g) => {
    const list = g.keys.map((k) => BY_KEY.get(k)).filter((s): s is Setting => !!s);
    const set = list.filter((s) => values[s.key] !== undefined).length;
    // on a check, a group opens by itself when something in it is set; the team's page shows them all
    const open = o.scope === 'team' || set > 0 || g.id === 'browser';
    return html`<details class="pws" data-group="${g.id}" ${open ? raw('open') : ''}>
      <summary class="pws-head"><span class="pws-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${raw(g.icon)}</svg></span>
        <span class="pws-t"><b>${g.title}</b><span class="mut">${g.about}</span></span>
        <span class="pws-n" data-count ${set ? '' : raw('hidden')}>${set} set</span></summary>
      <div class="pws-body">${list.map((s) => row(s, values[s.key], o, from))}</div></details>`;
  })}</div>`;
}

function row(
  s: Setting,
  cur: string | number | undefined,
  o: { prefix: string; team?: BrowserSettings | null; scope: 'check' | 'team' },
  from: string,
): Raw {
  const name = `${o.prefix}${s.key}`;
  const id = `fld-${s.key}`;
  const inh = inherited(s, o.scope === 'check' ? o.team : null);
  const isSet = cur !== undefined;
  let control: Raw;
  if (asPills(s)) {
    control = html`<div class="pwseg" role="radiogroup" aria-labelledby="${id}-l">
      <label class="pwseg-o inh" title="${from}: ${inh}"><input type="radio" name="${name}" value="" ${isSet ? '' : raw('checked')}><span>${from}<small>${inh}</small></span></label>
      ${(s.options ?? []).map((x) => html`<label class="pwseg-o"><input type="radio" name="${name}" value="${x.value}" ${String(cur ?? '') === x.value ? raw('checked') : ''}><span>${x.label}</span></label>`)}</div>`;
  } else if (s.kind === 'choice') {
    control = html`<select id="${id}" name="${name}"><option value="">${from} (${inh})</option>${(s.options ?? []).map((x) => html`<option value="${x.value}" ${String(cur ?? '') === x.value ? raw('selected') : ''}>${x.label}</option>`)}</select>`;
  } else if (s.kind === 'seconds') {
    control = html`<div class="unit"><input id="${id}" name="${name}" type="number" min="${s.min}" max="${s.max}" value="${cur ?? ''}" placeholder="${inh === 'not set' ? '' : inh.replace(/ s$/, '')}"><span>seconds</span></div>`;
  } else if (s.kind === 'lines') {
    control = html`<textarea id="${id}" name="${name}" rows="3" class="mono" placeholder="${s.placeholder ?? ''}">${cur ?? ''}</textarea>`;
  } else {
    control = html`<input id="${id}" name="${name}" type="text" class="${/secret|proxy|pac|cert|key/.test(s.key) ? 'mono' : ''}" value="${cur ?? ''}" placeholder="${s.placeholder ?? ''}" autocomplete="off" ${s.key === 'pw_proxy' ? raw('list="proxychoices"') : ''}>`;
  }
  return html`<div class="pwr ${isSet ? 'is-set' : ''}" data-key="${s.key}">
    <div class="pwr-l"><label id="${id}-l" for="${id}">${s.label}</label>
      <span class="pwr-st"><span class="chip own">Set here</span><span class="chip inh">${from}: ${inh}</span><button type="button" class="pwr-reset" data-reset title="Go back to the ${from.toLowerCase()} value">Reset</button></span>
      <p class="pwr-h">${s.help}</p></div>
    <div class="pwr-c">${control}</div></div>`;
}

export function changedCount(values: BrowserSettings): number {
  return Object.keys(values).length;
}
