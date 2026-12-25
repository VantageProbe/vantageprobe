/* eslint-disable @typescript-eslint/no-explicit-any */
// Tiny auto-escaping HTML templates. No client framework: pages are plain server-rendered HTML.
import type { User } from './auth';
import { hasNeed, needFor } from './permissions';
import { SECTIONS, sectionOf } from './sections';
import { selfRum } from './selfmonitor';
import { spanText } from './spantext';

export class Raw {
  constructor(public s: string) {}
  toString() {
    return this.s;
  }
}
export const raw = (s: string) => new Raw(s);
/** A number the database may hand back as text (numeric and bigint columns arrive as strings), or null when there was nothing to measure. */
export type Num = number | string | null;

/** A JSON object whose fields depend on what produced it, such as the result data of one check type: read it defensively. */
export type Json = Record<string, any>;

/** What a request carries (its body, address parameters and query string): anything at all until it has been checked, so it is `unknown` and must be narrowed before it is used. */
export type Input = Record<string, unknown>;

const ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

function part(v: unknown): string {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(part).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}

/** For each place of a template the quote it stands in when it is part of an attribute's value, or ''. */
function quotesOf(strings: TemplateStringsArray): string[] {
  let tag = false;
  let quote = '';
  return strings.slice(0, -1).map((s) => {
    for (const c of s)
      if (quote) quote = c === quote ? '' : quote;
      else if (tag && (c === '"' || c === "'")) quote = c;
      else if (c === '<') tag = true;
      else if (c === '>') tag = false;
    return quote;
  });
}
const places = new WeakMap<TemplateStringsArray, string[]>();

/**
 * Markup, with everything in it escaped that is not markup itself. An attribute holds text, so of markup that ends up in one (a time in a
 * tooltip) the words are kept.
 */
export function html(strings: TemplateStringsArray, ...vals: unknown[]): Raw {
  const quotes = places.get(strings) ?? quotesOf(strings);
  places.set(strings, quotes);
  let out = strings[0];
  vals.forEach((v, i) => {
    let s = part(v);
    if (quotes[i] && s.includes('<'))
      s = s.replace(/<[^>]*>/g, '').replaceAll(quotes[i], ESC[quotes[i]]);
    out += s + strings[i + 1];
  });
  return new Raw(out);
}

export const fmtMs = (ms: unknown) => {
  const n = Number(ms);
  if (ms === null || ms === undefined || !Number.isFinite(n)) return '–';
  return n >= 10000
    ? `${(n / 1000).toFixed(1)} s`
    : n >= 1000
      ? `${(n / 1000).toFixed(2)} s`
      : `${Math.round(n)} ms`;
};
/** Fewer runs than this and a 95th percentile is little more than the slowest of them. */
export const FEW_FOR_P95 = 20;
/**
 * A 95th percentile with the number of runs it came from: greyed, with a note, when there are too few for it to mean much. The value is still
 * shown (it is what the runs say), only not as firmly.
 */
export const p95Of = (v: unknown, n: number): Raw => {
  const s = fmtMs(v);
  if (s === '–' || n >= FEW_FOR_P95) return html`${s}`;
  return html`<span class="few" title="From only ${n} run${n === 1 ? '' : 's'}: a 95th percentile needs at least ${FEW_FOR_P95} to mean much">${s}</span>`;
};
/**
 * A network figure (a hop's latency, a jitter, a proxy's round trip) in one voice everywhere it appears: a hop of 0.14 ms must not read "0.1 ms" in the
 * picture and "0 ms" in the table. Below a millisecond two decimals, below ten one, then whole milliseconds, then seconds.
 */
export const fmtLatency = (v: unknown) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return '–';
  if (n < 1) return `${Number(n.toFixed(2))} ms`; // 0.14 ms, 0.2 ms (no trailing zero), never a bare 0 for a real reply
  if (n < 10) return `${n.toFixed(1)} ms`;
  if (n < 1000) return `${Math.round(n)} ms`;
  return fmtMs(n);
};
/** Several latencies of one thing (a minimum, an average, a maximum) with one precision and one unit, so "4.1 / 9.7 / 31.2 ms" does not become "4.1 ms / 9.7 ms / 31 ms". */
export const fmtLatencyRange = (values: unknown[], sep = ' / ') => {
  const ns = values.map((v) => (v === null || v === undefined || v === '' ? NaN : Number(v)));
  const mid = ns.find((n) => Number.isFinite(n));
  if (mid === undefined || ns.some((n) => Number.isFinite(n) && n >= 1000))
    return values.map(fmtLatency).join(sep);
  const d = mid < 1 ? 2 : mid < 10 ? 1 : 0;
  return ns.map((n) => (Number.isFinite(n) ? n.toFixed(d) : '–')).join(sep) + ' ms';
};
/** Packet loss as a percentage, with a decimal when it is not a whole number (a loss of 0.4% is not "0%"). */
export const fmtLoss = (v: unknown) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return '–';
  return Number.isInteger(n) || n >= 10 ? `${Math.round(n)}%` : `${n.toFixed(1)}%`;
};
export const fmtBytes = (b: unknown) => {
  const n = Number(b);
  if (b === null || b === undefined || !Number.isFinite(n)) return '–';
  return n >= 1048576
    ? `${(n / 1048576).toFixed(1)} MB`
    : n >= 1024
      ? `${(n / 1024).toFixed(1)} KB`
      : `${n} B`;
};
export const ago = (secs: unknown) => {
  const s = Number(secs);
  if (secs === null || secs === undefined || !Number.isFinite(s)) return 'never';
  if (s < 90) return `${Math.max(0, Math.round(s))}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A time in text the browser does not rewrite (a tooltip inside a chart): "Dec 4, 03:00 UTC", in the style of the charts. */
export const utcShort = (d: unknown): string => {
  const x = new Date(d as string);
  if (Number.isNaN(x.getTime())) return '–';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${MON[x.getUTCMonth()]} ${x.getUTCDate()}, ${p(x.getUTCHours())}:${p(x.getUTCMinutes())} UTC`;
};
export const when = (d: unknown) => {
  if (!d) return raw('–');
  const iso = new Date(d as string).toISOString();
  return html`<time datetime="${iso}">${iso.replace('T', ' ').slice(0, 19)} UTC</time>`;
};
/** A moment told by how far it is from now. An open page goes on counting (public/times.js uses the same words). */
const relative = (kind: 'ago' | 'for' | 'in', at: string | Date, say: (ms: number) => string) => {
  const t = new Date(at);
  return html`<time datetime="${t.toISOString()}" data-rel="${kind}">${say(Date.now() - t.getTime())}</time>`;
};
/** How long ago something was: "5m ago", or "never". */
export const timeAgo = (at: string | Date | null | undefined): Raw =>
  at ? relative('ago', at, (ms) => ago(ms / 1000)) : raw('never');
/** How long something has been going on: "2 h 14 min". */
export const timeSince = (at: string | Date): Raw => relative('for', at, spanText);
/** How long until something happens: "in 5 min". */
export const timeUntil = (at: string | Date): Raw =>
  relative('in', at, (ms) => (ms < 0 ? `in ${spanText(-ms)}` : 'in a moment'));
const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
export const badge = (status: string | null | undefined) =>
  html`<span class="badge ${status === 'passed' ? 'ok' : status === 'failed' ? 'bad' : 'muted'}">${sentence(status ?? 'no data')}</span>`;

export let APP_NAME = 'VantageProbe';
/** TRACE_URL_TEMPLATE, e.g. https://tempo.example.com/trace/{{trace_id}}: where a run's trace id opens in your tracing tool. */
export let TRACE_TEMPLATE = '';
export const setTraceTemplate = (t: string) => {
  TRACE_TEMPLATE = /^https?:\/\/.+\{\{trace_id\}\}/.test(t) ? t : '';
};
export const traceLink = (id: string): string | null =>
  TRACE_TEMPLATE ? TRACE_TEMPLATE.replace('{{trace_id}}', encodeURIComponent(id)) : null;
export const setAppName = (n: string) => {
  if (n) APP_NAME = n;
};

export type Pt = { status: string | null; duration_ms: number | null };

/** One tick per recent run: colour = outcome. Latency has its own sparkline, so the ticks stay a clean, comparable pattern. */
/** One half hour of the last 24: how many runs there were and how many failed. A slot with no runs is empty, not passed. */
export interface Slot {
  runs: number;
  failed: number;
}

/** The last 24 hours as 48 half-hour slots, oldest first, counted like the "24 h" figure: red if any run failed, filled if runs passed, empty if none ran. */
export function ribbon24(slots: Slot[]): Raw {
  const bars: string[] = [];
  const n = slots.length;
  slots.forEach((s, i) => {
    const ago = (n - 1 - i) * 30;
    const when =
      ago === 0
        ? 'the last half hour'
        : `${ago >= 60 ? `${Math.floor(ago / 60)} h ${ago % 60 ? `${ago % 60} min ` : ''}` : `${ago} min `}ago`;
    const what = !s.runs
      ? 'no runs'
      : `${s.runs} run${s.runs === 1 ? '' : 's'}${s.failed ? `, ${s.failed} failed` : ', all passed'}`;
    bars.push(
      `<i class="${s.failed ? 'f' : s.runs ? '' : 'e'}" title="${esc(`${what}, ${when}`)}"></i>`,
    );
  });
  return raw(
    `<span class="ribbon" role="img" aria-label="the last 24 hours, in half hours">${bars.join('')}</span>`,
  );
}

export function ribbon(points: Pt[], n = 48): Raw {
  const pts = points.slice(-n);
  const bars: string[] = [];
  for (let i = 0; i < n - pts.length; i++) bars.push('<i class="e"></i>');
  for (const p of pts)
    bars.push(
      `<i class="${p.status === 'failed' ? 'f' : p.status === 'passed' ? '' : 'e'}" title="${esc(p.status ?? '')} ${esc(fmtMs(p.duration_ms))}"></i>`,
    );
  return raw(
    `<span class="ribbon" role="img" aria-label="last ${pts.length} runs">${bars.join('')}</span>`,
  );
}

/**
 * A small trend line of times. It starts at zero, so a check that wavers between 95 and 110 ms looks steady and one that
 * doubles looks it; stretched to its own lowest and highest every line would look equally jumpy. The latest point is marked.
 */
export function spark(values: number[], w = 96, h = 26): Raw {
  const v = values.filter((x) => Number.isFinite(x));
  if (v.length < 2) return raw(`<svg class="spark" width="${w}" height="${h}"></svg>`);
  const lo = Math.min(0, ...v),
    hi = Math.max(...v),
    span = hi - lo || 1;
  const xy = v.map((y, i) => [
    (i / (v.length - 1)) * (w - 4) + 1,
    h - 3 - ((y - lo) / span) * (h - 6),
  ]);
  const pts = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`);
  const [lx, ly] = xy[xy.length - 1];
  return raw(
    `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(`from ${fmtMs(Math.min(...v))} to ${fmtMs(hi)}, latest ${fmtMs(v[v.length - 1])}`)}"><title>${esc(`${fmtMs(Math.min(...v))} to ${fmtMs(hi)} · latest ${fmtMs(v[v.length - 1])}`)}</title><polyline points="${pts.join(' ')}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2" fill="currentColor"/></svg>`,
  );
}

/** A hue for a tag, the same every time: tags are told apart by colour, and none looks like the type of the check. */
export const tagHue = (tag: string): number => {
  let h = 7;
  for (const ch of tag.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (h % 12) * 30; // twelve distinct hues
};
/** A tag as a link that filters the list to it, in its own colour. */
export const tagChip = (tag: string) =>
  html`<a class="chip tag" style="--tag-h:${tagHue(tag)}" href="/checks?tag=${encodeURIComponent(tag)}">${tag}</a>`;

export const dot = (state: 'ok' | 'bad' | 'warn' | 'off') =>
  raw(`<span class="dot ${state}" aria-hidden="true"></span>`);

const ICONS: Record<string, string> = {
  ticket:
    '<path d="M3 9a2 2 0 0 0 0 6v3a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-3a2 2 0 0 1 0-6V6a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1z"/><path d="M14 5v2M14 11v2M14 17v2"/>',
  overview:
    '<rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/>',
  checks: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  agents:
    '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  runs: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  alerts: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  wrench:
    '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>',
  braces:
    '<path d="M8 4C6 4 5 5 5 7v2c0 1.5-1 3-3 3 2 0 3 1.5 3 3v2c0 2 1 3 3 3M16 4c2 0 3 1 3 3v2c0 1.5 1 3 3 3-2 0-3 1.5-3 3v2c0 2-1 3-3 3"/>',
  code: '<path d="m8 8-5 4 5 4M16 8l5 4-5 4M14 5l-4 14"/>',
  chart: '<path d="M5 20V11M12 20V4M19 20v-6"/>',
  share:
    '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="m8.2 10.8 7.6-3.6M8.2 13.2l7.6 3.6"/>',
  radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><path d="m12 12 6-6"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
  branch:
    '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="9" r="2.5"/><path d="M6 8.5v7M18 11.5c0 3-4 3-8 5.5"/>',
  layout: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>',
  incident: '<path d="M12 3.5 21.5 20h-19z"/><path d="M12 10v4.5M12 17.5h.01"/>',
  flask:
    '<path d="M9 3h6M10 3v6L5 19a1.5 1.5 0 0 0 1.4 2h11.2a1.5 1.5 0 0 0 1.4-2L14 9V3"/><path d="M7.5 15h9"/>',
  broadcast:
    '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19 5a10 10 0 0 1 0 14M5 19a10 10 0 0 1 0-14"/>',
  workflow:
    '<rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><path d="M10 6h2.5a3 3 0 0 1 3 3v6"/><path d="m13.5 13 2 2 2-2"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  gauge: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="m12 17 4-5"/><path d="M12 17h.01"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><path d="M12 12h.01"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/>',
  audit:
    '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
  sliders:
    '<path d="M3 6h9M18 6h3M3 12h3M12 12h9M3 18h11M20 18h1"/><circle cx="15" cy="6" r="2.2"/><circle cx="9" cy="12" r="2.2"/><circle cx="17" cy="18" r="2.2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  chevs: '<path d="m7 15 5 5 5-5M7 9l5-5 5 5"/>',
  chevr: '<path d="m9 6 6 6-6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  play: '<path d="M7 4.5v15l13-7.5z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  users:
    '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.4c2 .7 3.5 2.4 3.5 5.6"/>',
  team: '<path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16M16 9h2a2 2 0 0 1 2 2v10M8 7h4M8 11h4M8 15h4M3 21h18"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  keyboard:
    '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
  checkc: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  enter: '<path d="M20 5v7a3 3 0 0 1-3 3H5M9 11l-4 4 4 4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
export const icon = (n: string, size = 18) =>
  raw(
    `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n] ?? ''}</svg>`,
  );

import { VERSION } from './metrics';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * What goes after ?v= on every script and stylesheet: a fingerprint of the files themselves, so a
 * browser fetches the new ones as soon as an
 * upgrade changes them (the version number alone does not change between builds, and assets are
 * cached for an hour).
 */
export const ASSET_V = (() => {
  try {
    const dir = path.resolve(__dirname, '..', '..', 'public');
    const h = createHash('sha256');
    for (const f of fs
      .readdirSync(dir)
      .filter((x) => /\.(js|css)$/.test(x))
      .sort()) {
      const st = fs.statSync(path.join(dir, f));
      h.update(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
    }
    return `${VERSION}-${h.digest('hex').slice(0, 8)}`;
  } catch {
    return VERSION;
  }
})();

/** Applied before first paint so there is no flash: theme (system, light or dark) and the collapsed sidebar. */
export const THEME_SCRIPT = `try{var d=document.documentElement,t=localStorage.getItem('theme')||'system';d.setAttribute('data-theme-pref',t);d.setAttribute('data-theme',t==='system'?(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'):t);if(localStorage.getItem('rail')==='collapsed')d.setAttribute('data-rail','collapsed')}catch(e){}`;

/** Everything a page needs in <head>: theme, fonts, the stylesheet. Public so the sign-in page can use it too. */
export const headCommon = (
  title: string,
) => `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${esc(title)}</title><script>${THEME_SCRIPT}</script>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="icon" href="/assets/favicon-32.png" sizes="32x32" type="image/png"><link rel="apple-touch-icon" href="/assets/apple-touch-icon.png"><link rel="manifest" href="/assets/site.webmanifest"><meta name="theme-color" content="#14213d">
<link rel="preload" href="/assets/fonts/geist-latin.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/assets/app.css?v=${ASSET_V}">`;

/** The mark: a centre dot ringed by six more, the many eyes of the giant the product is named after. In the page's own ink so it follows the theme. */
export const logoMark = (size = 15) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="3.3"/><circle cx="12" cy="3.9" r="1.95"/><circle cx="19.0" cy="7.95" r="1.95"/><circle cx="19.0" cy="16.05" r="1.95"/><circle cx="12" cy="20.1" r="1.95"/><circle cx="5.0" cy="16.05" r="1.95"/><circle cx="5.0" cy="7.95" r="1.95"/></svg>`;

type NavItem = [href: string, label: string, icon: string, key?: string];
const navGroups = (user: User): { label?: string; items: NavItem[] }[] =>
  user.groups
    ? [
        { items: [['/', 'Overview', 'overview']] },
        {
          label: 'Monitor',
          items: [
            ['/checks', 'Checks', 'checks'],
            ['/runs', 'Runs', 'runs'],
          ],
        },
        {
          label: 'Analyze',
          items: [
            ['/dashboards', 'Fleet dashboard', 'chart'],
            ['/sla', 'SLA reports', 'target'],
          ],
        },
        { label: 'Admin', items: [['/settings', 'Account', 'sliders']] },
      ]
    : [
        { items: [['/', 'Overview', 'overview']] },
        {
          label: 'Monitor',
          items: [
            ['/checks', 'Checks', 'checks'],
            ['section:fleet', 'Agents', 'agents'],
            ['/runs', 'Runs', 'runs'],
            ['/endpoints', 'Endpoints', 'laptop'],
            ['section:alerting', 'Alerts', 'alerts', 'alerts'],
            ['/workflows', 'Workflows', 'workflow'],
          ],
        },
        {
          label: 'Analyze',
          items: [
            ['section:dashboards', 'Dashboards', 'chart'],
            ['/explore', 'Explore', 'search'],
            ['/real-users', 'Real users', 'users'],
            ['/changes', 'Changes', 'branch'],
            ['section:service', 'Service levels', 'gauge'],
            ['section:sharing', 'Sharing', 'broadcast'],
          ],
        },
        {
          label: 'Build',
          items: [['section:library', 'Library', 'flask']],
        },
        {
          label: 'Admin',
          items: [['/settings', 'Settings', 'sliders']],
        },
      ];

const initials = (name: string) =>
  (name.match(/[A-Za-z0-9]+/g) ?? ['?'])
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

const asset = (name: string) => `<script src="/assets/${name}.js?v=${ASSET_V}" defer></script>`;
/** The scripts every page has, in the order they run (each does nothing on a page that has nothing for it). */
const SCRIPTS = [
  'pathribbon',
  'lanes',
  'visualdiff',
  'mapzoom',
  'agents',
  'endpointview',
  'chart',
  'waterfall',
  'rangenav',
  'txview',
  'fold',
  'runpick',
  'confirm',
  'msel',
  'specpick',
  'insertpicker',
  'runsfilter',
  'location',
  'pwsettings',
  'nextrun',
  'board',
  'bulk',
];

/** Kept before any script changes the page: what the server sent, which a newer page is compared with (public/livepatch.js). */
const AS_SENT = `<script>mainAsSent=document.implementation.createHTMLDocument('').importNode(document.getElementById('main'),true)</script>`;

/**
 * A page of the application. `script` is what the page itself runs in the browser before it is first painted. It stands behind the page, not in
 * it: what is in the page is compared with newer states of it and brought up to date while it is open.
 */
export function layout(title: string, user: User, active: string, body: Raw, script = ''): string {
  // the page keeps itself up to date; the token says what it shows as of now, and without one nothing on it changes by itself (pulse.ts)
  const live = user.pulse !== undefined;
  const scripts = [
    ...(live ? ['livepatch', 'pulse'] : []), // before any other script has changed the page
    'times',
    'shell',
    ...(hasNeed(user, 'checks.view') && !user.groups ? ['assistant'] : []),
    ...SCRIPTS,
  ];
  // only what this role may open: the same table the server enforces decides what the menu shows
  // a section is one entry that opens its first page this person may open
  const entryOf = new Map<string, string>();
  const groups = navGroups(user)
    .map((g) => ({
      ...g,
      items: g.items.flatMap((item): NavItem[] => {
        if (!item[0].startsWith('section:'))
          return hasNeed(user, needFor('GET', item[0])) ? [item] : [];
        const sec = SECTIONS.find((x) => `section:${x.id}` === item[0]);
        const first = sec?.tabs.find(([h]) => hasNeed(user, needFor('GET', h)));
        if (!sec || !first) return [];
        for (const [h] of sec.tabs) entryOf.set(h, first[0]);
        return [[first[0], item[1], item[2], item[3]]];
      }),
    }))
    .filter((g) => g.items.length);
  const all = groups.flatMap((g) => g.items);
  // a page under /settings (roles, tokens, SCIM, the audit log, the API reference) belongs to
  // Settings, and a page of a section is highlighted under that section's entry
  const tab = sectionOf(active);
  const tabHref = tab?.tabs.find(([h]) => active === h || active.startsWith(`${h}/`))?.[0];
  const here =
    (tabHref && entryOf.get(tabHref)) ||
    (['/audit', '/api-docs'].some((h) => active === h || active.startsWith(`${h}/`))
      ? '/settings'
      : active);
  const section =
    all.find((i) => i[0] === here) ??
    all
      .filter((i) => i[0] !== '/' && here.startsWith(`${i[0]}/`))
      .sort((x, y) => y[0].length - x[0].length)[0];
  // Top-level pages already say where they are in their own heading; the trail is for pages one
  // level down.
  const crumbs =
    section &&
    ![section[1], ...(tab?.tabs.flatMap(([, l, t]) => (t ? [l, t] : [l])) ?? [])].some(
      (l) => l.toLowerCase() === title.trim().toLowerCase(),
    )
      ? `<a href="${section[0]}">${esc(section[1])}</a><span class="sepc">/</span><b>${esc(title)}</b>`
      : '';
  const multi = user.orgs.length > 1 || user.superadmin;
  const wsInner = `<span class="tile">${logoMark()}</span><span class="ws-name"><b>${esc(user.orgName)}</b><small>${esc(APP_NAME)}</small></span>`;
  const workspace = multi
    ? `<details class="pop" id="ws"><summary class="ws" aria-label="Switch team">${wsInner}<span class="chev">${icon('chevs', 14).s}</span></summary>
<div class="menu" role="menu"><div class="mh">Teams</div>${user.orgs.map((o) => `<form method="post" action="/org/switch"><input type="hidden" name="org" value="${esc(o.slug)}"><button class="mi" role="menuitem" type="submit">${icon('team', 15).s}<span>${esc(o.name)}</span>${o.slug === user.orgSlug ? `<span class="chk">${icon('check', 15).s}</span>` : ''}</button></form>`).join('')}
${user.superadmin ? `<div class="msep"></div><a class="mi" role="menuitem" href="/settings">${icon('sliders', 15).s}<span>Manage teams</span></a>` : ''}</div></details>`
    : `<div class="ws" style="cursor:default">${wsInner}</div>`;
  const nav = groups
    .map(
      (g) =>
        `${g.label ? `<div class="nav-h">${esc(g.label)}</div>` : ''}${g.items
          .map(
            ([h, l, ic, key]) =>
              `<a href="${h}" class="${section?.[0] === h ? 'on' : ''}" title="${esc(l)}"${here === h ? ' aria-current="page"' : section?.[0] === h ? ' aria-current="true"' : ''}>${icon(ic, 16).s}<span>${esc(l)}</span>${key ? `<span class="badge-n" data-badge="${key}" hidden></span><i class="dotn" data-dotn="${key}" hidden></i>` : ''}</a>`,
          )
          .join('')}`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head>${headCommon(`${title} · ${APP_NAME}`)}${live ? `<meta name="pulse"${user.pulse === null ? '' : ` content="${esc(user.pulse)}"`}>` : ''}
<script type="speculationrules">{"prefetch":[{"where":{"and":[{"href_matches":"/*"},{"not":{"href_matches":["/artifacts/*","/assets/*","/logout","/*.csv","/*.md","/*evidence*"]}},{"not":{"selector_matches":"[data-pick]"}}]},"eagerness":"moderate"}]}</script></head><body data-org="${esc(user.orgSlug)}">
<a class="skip" href="#main">Skip to content</a>
<div class="app"><aside class="rail" id="rail" aria-label="Main">
<div class="rail-top">${workspace}<button class="searchbtn" id="cmdk-open" type="button" aria-label="Search and commands">${icon('search', 15).s}<span>Search</span><kbd>⌘K</kbd></button></div>
<nav>${nav}</nav>
<div class="rail-foot"><button class="collapse" id="collapse" type="button" aria-label="Collapse sidebar">${icon('panel', 16).s}<span>Collapse</span></button>
<details class="pop" id="me"><summary class="me" aria-label="Account menu"><span class="avatar">${esc(initials(user.name))}</span><span class="me-name"><b>${esc(user.name)}</b><small>${user.superadmin ? 'site admin' : user.role}</small></span><span class="chev mut" style="margin-left:auto">${icon('chevs', 14).s}</span></summary>
<div class="menu up" role="menu"><div class="mh">Appearance</div>
<div class="seg3" role="group" aria-label="Theme"><button type="button" data-theme-set="system" aria-pressed="false">${icon('monitor', 14).s}Auto</button><button type="button" data-theme-set="light" aria-pressed="false">${icon('sun', 14).s}Light</button><button type="button" data-theme-set="dark" aria-pressed="false">${icon('moon', 14).s}Dark</button></div>
<button class="mi" type="button" id="kbd-help" role="menuitem">${icon('keyboard', 15).s}<span>Keyboard shortcuts</span><kbd>?</kbd></button><div class="msep"></div>
<form method="post" action="/logout"><button class="mi dng" type="submit" role="menuitem">${icon('logout', 15).s}<span>Sign out</span></button></form></div></details></div></aside>
<div class="content"><header class="topbar" id="topbar"><button class="menubtn" id="menubtn" type="button" aria-label="Open menu">${icon('menu', 18).s}</button>${crumbs ? `<nav class="crumbs" aria-label="Breadcrumb">${crumbs}</nav>` : ''}<a class="gstat" id="gstat" href="/alerts" hidden></a></header>
<main id="main">${user.initialPassword ? `<div class="banner bad" role="status"><b>Change your password</b><span class="mut">You are signed in with the password the first start generated, which is also kept in a file on the server. Choose your own.</span> <a class="btn sm" href="/settings?tab=account">Change it</a></div>` : ''}${body.s}</main>${live ? AS_SENT : ''}${script ? `<script>${script}</script>` : ''}</div><div class="scrim" id="scrim"></div></div>
<div class="toasts" id="toasts" role="region" aria-label="Notifications" aria-live="polite"></div><div class="nprog" id="nprog"></div>
${scripts.map(asset).join('')}${selfRum.key ? `<script async src="/rum.js" data-key="${selfRum.key}"></script>` : ''}</body></html>`;
}
