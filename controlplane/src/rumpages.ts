/* eslint-disable @typescript-eslint/no-explicit-any */
import type { User } from './auth';
import { can } from './permissions';
import { fmtVital, rate, VITALS, type VitalDef } from './vitals';
import { head } from './pages.kit';
import { html, layout, type Input, type Num, when } from './views';
import type { RumSiteRow } from './dbtypes';

export const RANGES: Record<string, { label: string; sql: string; bucket: string }> = {
  '24h': { label: 'Last 24 hours', sql: '24 hours', bucket: '1 hour' },
  '7d': { label: 'Last 7 days', sql: '7 days', bucket: '6 hours' },
  '30d': { label: 'Last 30 days', sql: '30 days', bucket: '1 day' },
};

/** The ways a site's visits can be split: what the column is called, and the SQL that names the group of a row. */
export const BREAKDOWNS: Record<string, { label: string; sql: string }> = {
  page: { label: 'Page', sql: 'page' },
  device: { label: 'Device', sql: 'device' },
  browser: { label: 'Browser', sql: "COALESCE(browser, 'Other')" },
  os: { label: 'System', sql: "COALESCE(os, 'Other')" },
  conn: { label: 'Connection', sql: "COALESCE(conn, 'not reported')" },
  nav: { label: 'How reached', sql: "COALESCE(nav, 'not reported')" },
};

const COL: Record<VitalDef['key'], string> = {
  lcp_ms: 'lcp_ms',
  cls: 'cls',
  inp_ms: 'inp_ms',
  fcp_ms: 'fcp_ms',
  ttfb_ms: 'ttfb_ms',
};

/** SQL that summarises each Core Web Vital over the rows of a group: how many reported it, the 75th percentile (the figure Google judges a site by) and how many were good, fair and poor. */
/** The columns `vitalsSelect()` makes for each vital: how many reports, the 75th percentile, and how many were good, fair and poor. */
type VitalColumns = {
  [K in VitalDef['key'] as `${K}_${'n' | 'p75' | 'good' | 'ok' | 'poor'}`]: Num;
};

/** Views of a site over a period, with the vitals measured in them. */
export type RumStats = { views: number } & VitalColumns;
/** The totals for a period: the vitals, the load time, and how many visits were good overall and hit an error. */
export type RumTotals = RumStats & {
  load_ms_p75: Num;
  with_errors: number;
  good_visits: number;
  rated_visits: number;
};
/** One group of a breakdown (a page, a browser, a connection type…). */
export type RumGroupStats = RumStats & { label: string; load_ms_p75: Num; with_errors: number };
export type RumBucket = { t: Num; views: number; lcp_p75: Num; with_errors: number };
export type RumErrorGroup = { message: string; n: number; last: Date; page: string; pages: number };

/** What the site's browser checks measured over the same period: the median of each vital, over this many runs. */
export type RumSynthetic = { runs: number } & Partial<Record<VitalDef['key'], Num>>;

/** A site in the list, with how many views it reported lately. */
export type RumListSite = RumSiteRow & { views: number; lcp_ms_p75: Num };

export const vitalsSelect = () =>
  VITALS.map((v) => {
    const c = COL[v.key];
    return `count(${c})::int AS ${v.key}_n, percentile_cont(0.75) WITHIN GROUP (ORDER BY ${c}) FILTER (WHERE ${c} IS NOT NULL) AS ${v.key}_p75,
    count(*) FILTER (WHERE ${c} <= ${v.good})::int AS ${v.key}_good, count(*) FILTER (WHERE ${c} > ${v.good} AND ${c} <= ${v.poor})::int AS ${v.key}_ok, count(*) FILTER (WHERE ${c} > ${v.poor})::int AS ${v.key}_poor`;
  }).join(', ');

const cls = (r: string) => (r === 'good' ? 'ok' : r === 'ok' ? 'warn' : 'bad');
const word = (r: string) => (r === 'good' ? 'good' : r === 'ok' ? 'needs work' : 'poor');
const cell = (v: VitalDef, p75: unknown) =>
  p75 === null || p75 === undefined
    ? html`<span class="mut">–</span>`
    : html`<span class="badge ${cls(rate(v, Number(p75)))}" title="${word(rate(v, Number(p75)))}">${fmtVital(v, Number(p75))}</span>`;

const dist = (v: VitalDef, row: RumStats) => {
  const n = Number(row[`${v.key}_n`]);
  if (!n) return html`<span class="mut">no reports</span>`;
  const g = Number(row[`${v.key}_good`]),
    o = Number(row[`${v.key}_ok`]),
    p = Number(row[`${v.key}_poor`]);
  const pc = (x: number) => Math.round((100 * x) / n);
  return html`<div class="dist" role="img" aria-label="${pc(g)}% good, ${pc(o)}% need work, ${pc(p)}% poor"><i class="g" style="width:${(100 * g) / n}%"></i><i class="o" style="width:${(100 * o) / n}%"></i><i class="p" style="width:${(100 * p) / n}%"></i></div>
    <span class="mut">${pc(g)}% good · ${pc(o)}% fair · ${pc(p)}% poor</span>`;
};

export function rumListPage(
  u: User,
  d: { sites: RumListSite[]; flash?: string; ok?: string; form?: Input },
) {
  const edit = can(u, 'checks.edit');
  return layout(
    'Real users',
    u,
    '/real-users',
    html`
    ${head('Real users', 'Core Web Vitals from the browsers of people who visit your site, beside what your browser checks measure.')}
    ${d.flash ? html`<div class="err" role="alert">${d.flash}</div>` : ''}${d.ok ? html`<div class="note" role="status">${d.ok}</div>` : ''}
    ${
      d.sites.length
        ? html`<div class="card"><table><tr><th>Site</th><th>May report from</th><th class="n">Visits (24 h)</th><th>LCP, 75th percentile</th><th></th></tr>
      ${d.sites.map(
        (
          s,
        ) => html`<tr><td><a href="/real-users/${s.id}"><b>${s.name}</b></a>${s.enabled ? '' : html` <span class="badge muted">Off</span>`}</td><td class="mono">${(s.origins as string[]).join(', ')}</td><td class="n">${Number(s.views).toLocaleString('en-US')}</td>
        <td>${cell(VITALS[0], s.lcp_ms_p75)}</td><td class="n"><a class="btn sm" href="/real-users/${s.id}">Open</a></td></tr>`,
      )}</table></div>`
        : html`<div class="card empty"><b>No sites yet</b>Add a site, put one line in its pages, and the Core Web Vitals people actually experience show up here, next to what your browser checks measure.</div>`
    }
    ${
      edit
        ? html`<h2>Add a site</h2><form class="card" method="post" action="/real-users/new" style="max-width:640px">
      <label>Name</label><input type="text" name="name" required maxlength="60" value="${d.form?.name ?? ''}" placeholder="Shop">
      <label>Sites allowed to report <small>(one per line: shop.example.com, or *.example.com for every subdomain. Reports from any other site are ignored)</small></label>
      <textarea name="origins" rows="3" required placeholder="shop.example.com">${d.form?.origins ?? ''}</textarea>
      <p><button class="pri">Add site</button></p></form>`
        : ''
    }
    <p class="mut">The snippet sets no cookie and keeps no identifier. Servers store the page as a path without query or numbers, never an address or a user agent, and browsers that send Do Not Track are left out.</p>`,
  );
}

const pct = (n: number, of: number) => (of ? Math.round((1000 * n) / of) / 10 : 0);
const loadCell = (ms: unknown) =>
  ms === null || ms === undefined
    ? html`<span class="mut">–</span>`
    : html`${(Number(ms) / 1000).toFixed(Number(ms) < 10000 ? 2 : 1)} s`;

/** Visits over time as bars, each coloured by how the 75th percentile LCP of that stretch rates. */
function trend(series: RumBucket[], step: string) {
  if (!series.length)
    return html`<p class="mut" style="margin:0">No visits in this period yet.</p>`;
  const W = 720,
    H = 120,
    gap = 2;
  const max = Math.max(1, ...series.map((b) => Number(b.views)));
  const bw = Math.max(2, W / series.length - gap);
  const lcp = VITALS[0];
  const unit = step === '1 day' ? 'day' : step === '6 hours' ? '6 hours' : 'hour';
  return html`<svg class="rumtrend" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Visits per ${unit}">${series.map(
    (b, i) => {
      const h = Math.max(2, (Number(b.views) / max) * (H - 4));
      const r = b.lcp_p75 === null ? 'none' : rate(lcp, Number(b.lcp_p75));
      const at = new Date(Number(b.t)).toISOString().replace('T', ' ').slice(0, 16);
      return html`<rect class="rb ${r}" x="${(i * (bw + gap)).toFixed(1)}" y="${(H - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5"><title>${at} UTC: ${Number(b.views)} visits${b.lcp_p75 === null ? '' : `, LCP ${fmtVital(lcp, Number(b.lcp_p75))}`}${Number(b.with_errors) ? `, ${Number(b.with_errors)} with errors` : ''}</title></rect>`;
    },
  )}</svg>
  <div class="rumkey"><span>Bar height: visits per ${unit}</span><span><i class="rb good"></i>LCP good</span><span><i class="rb ok"></i>needs work</span><span><i class="rb poor"></i>poor</span></div>`;
}

export function rumSitePage(
  u: User,
  d: {
    site: RumSiteRow;
    range: string;
    by: string;
    total: RumTotals;
    rows: RumGroupStats[];
    series: RumBucket[];
    errors: RumErrorGroup[];
    synthetic: RumSynthetic | null;
    /** The team's checks of this site's hosts. */
    checks?: Array<{ id: string; name: string; type: string }>;
    snippet: string;
    base: string;
    flash?: string;
    ok?: string;
  },
) {
  const s = d.site;
  const edit = can(u, 'checks.edit');
  const t = d.total;
  const views = Number(t.views);
  const synth = d.synthetic;
  const sn = synth ? Number(synth.runs) : 0;
  const good = pct(Number(t.good_visits), Number(t.rated_visits));
  const errPct = pct(Number(t.with_errors), views);
  const link = (extra: Record<string, string>) =>
    `/real-users/${s.id}?${new URLSearchParams({ range: d.range, by: d.by, ...extra })}`;
  const label = BREAKDOWNS[d.by].label;
  const cores = VITALS.filter((v) => v.core);
  return layout(
    `Real users: ${s.name}`,
    u,
    '/real-users',
    html`
    <div class="head"><div><h1>${s.name}${s.enabled ? '' : html` <span class="badge muted">Off</span>`}</h1><div class="sub">Reports from <span class="mono">${(s.origins as string[]).join(', ')}</span> · <a href="/real-users">All sites</a></div></div></div>
    ${d.flash ? html`<div class="err" role="alert">${d.flash}</div>` : ''}${d.ok ? html`<div class="note" role="status">${d.ok}</div>` : ''}
    <div class="seg">${Object.entries(RANGES).map(([k, r]) => html`<a href="${link({ range: k })}" class="${k === d.range ? 'on' : ''}">${r.label}</a>`)}</div>
    ${
      views === 0
        ? html`<div class="card empty"><b>No reports in this period yet</b>Add the snippet below to the pages of ${(s.origins as string[])[0]}. Reports arrive when visitors leave or hide a page, so give it a few minutes after the first visits.</div>`
        : html`
    <div class="grid dk" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      <div class="kpi"><span class="v">${views.toLocaleString('en-US')}</span><span class="l">visits</span></div>
      <div class="kpi ${good >= 75 ? '' : good >= 50 ? 'warn' : 'bad'}" title="Visits where the largest paint, the slowest interaction and the layout shift were all good"><span class="v">${Number(t.rated_visits) ? `${good}%` : '–'}</span><span class="l">good experience</span></div>
      <div class="kpi"><span class="v">${cell(VITALS[0], t.lcp_ms_p75)}</span><span class="l">LCP, 75th percentile</span></div>
      <div class="kpi"><span class="v">${loadCell(t.load_ms_p75)}</span><span class="l">page load, 75th percentile</span></div>
      <div class="kpi ${errPct === 0 ? '' : errPct < 2 ? 'warn' : 'bad'}"><span class="v">${errPct}%</span><span class="l">visits with a script error</span></div>
    </div>
    <h2>Visits over time</h2><div class="card">${trend(d.series, RANGES[d.range].bucket)}</div>
    <h2>Core Web Vitals</h2><div class="card">
    <table><tr><th>Metric</th><th>Real users, 75th percentile</th><th>How visits were rated</th><th class="n">Reported by</th><th>Browser checks, median${sn ? html` <span class="mut">(${sn.toLocaleString('en-US')} runs)</span>` : ''}</th></tr>
      ${VITALS.map(
        (
          v,
        ) => html`<tr><td><b>${v.short}</b> <span class="mut">${v.name}</span><div class="mut" style="font-size:12px">${v.hint}</div></td><td>${cell(v, t[`${v.key}_p75`])}</td><td>${dist(v, t)}</td>
        <td class="n">${Number(t[`${v.key}_n`]).toLocaleString('en-US')}</td><td>${synth && synth[v.key] !== null && synth[v.key] !== undefined ? cell(v, synth[v.key]) : html`<span class="mut">${sn ? '–' : 'no browser check for this site'}</span>`}</td></tr>`,
      )}</table>
    <p class="mut" style="margin:8px 0 0">The 75th percentile is the figure Google judges a site by: three visits in four were at least this good. Browser checks run from your agents in a controlled setting, so they are steadier and usually faster than real visits. A gap points at devices, networks or content your checks do not see.</p></div>
    ${d.checks?.length ? html`<p class="mut" style="margin:-4px 0 14px">Checks of this site: ${d.checks.map((c, i) => html`${i ? ', ' : ''}<a href="/checks/${c.id}">${c.name}</a>`)}. Each shows these visitors beside its own runs.</p>` : ''}
    <h2>Who is affected</h2>
    <div class="seg" aria-label="Break visits down by">${Object.entries(BREAKDOWNS).map(([k, b]) => html`<a href="${link({ by: k })}" class="${k === d.by ? 'on' : ''}">${b.label}</a>`)}</div>
    <div class="card flush"><table><tr><th style="padding-left:18px">${label}</th><th class="n">Visits</th><th>Share</th>${cores.map((v) => html`<th>${v.short}</th>`)}<th class="n">Load</th><th class="n">Errors</th></tr>
      ${d.rows.map((r) => html`<tr><td style="padding-left:18px" class="${d.by === 'page' ? 'mono' : ''}">${r.label}</td><td class="n">${Number(r.views).toLocaleString('en-US')}</td><td style="min-width:90px"><div class="share"><i style="width:${pct(Number(r.views), views)}%"></i></div></td>${cores.map((v) => html`<td>${cell(v, r[`${v.key}_p75`])}</td>`)}<td class="n">${loadCell(r.load_ms_p75)}</td><td class="n">${Number(r.with_errors) ? html`<span class="${pct(Number(r.with_errors), Number(r.views)) >= 2 ? 'bad' : ''}">${pct(Number(r.with_errors), Number(r.views))}%</span>` : html`<span class="mut">0%</span>`}</td></tr>`)}</table></div>
    <h2>Script errors</h2><div class="card flush">${
      d.errors.length
        ? html`<table><tr><th style="padding-left:18px">Message</th><th class="n">Times</th><th>Where</th><th>Last seen</th></tr>
      ${d.errors.map((e) => html`<tr><td style="padding-left:18px" class="mono">${e.message}</td><td class="n">${Number(e.n).toLocaleString('en-US')}</td><td class="mono">${e.page}${Number(e.pages) > 1 ? html` <span class="mut">and ${Number(e.pages) - 1} more</span>` : ''}</td><td>${when(e.last)}</td></tr>`)}</table>`
        : html`<div class="empty"><b>No script errors reported</b>JavaScript errors and unhandled promise rejections that visitors hit show up here, grouped by message.</div>`
    }</div>`
    }
    <h2>Install</h2><div class="card"><p>Put this in the <code>&lt;head&gt;</code> of the pages to measure. It loads from this server and reports to it; add <code>data-sample="0.25"</code> to report one visit in four.</p>
      <pre class="mono" data-copy="the snippet" style="user-select:all;white-space:pre-wrap;word-break:break-all">${d.snippet}</pre>
      <p class="mut">The key is public: it only identifies the site, and reports are accepted only from the sites listed above. Created ${when(s.created_at)}.</p></div>
    ${
      edit
        ? html`<h2>Manage</h2><div class="card" style="max-width:640px">
      <form method="post" action="/real-users/${s.id}/origins"><label>Sites allowed to report</label><textarea name="origins" rows="3">${(s.origins as string[]).join('\n')}</textarea><p><button class="btn">Save sites</button></p></form>
      <div class="row" style="gap:10px;margin-top:6px">
        <form method="post" action="/real-users/${s.id}/${s.enabled ? 'disable' : 'enable'}"><button class="btn">${s.enabled ? 'Stop accepting reports' : 'Accept reports again'}</button></form>
        <form method="post" action="/real-users/${s.id}/rotate" data-confirm-title="Make a new key?" data-confirm="The snippet on your pages stops reporting until you replace its key." data-confirm-ok="Make a new key"><button class="btn">Make a new key</button></form>
        <form method="post" action="/real-users/${s.id}/delete" data-confirm-title="Delete this site?" data-confirm="Everything it reported is deleted too." data-confirm-ok="Delete site"><button class="btn danger">Delete</button></form></div></div>`
        : ''
    }
    <style>
      .rumtrend{width:100%;height:120px;display:block}
      .rb{fill:var(--mut)}.rb.good{fill:var(--ok,#16a34a)}.rb.ok{fill:var(--warn,#f59e0b)}.rb.poor{fill:var(--bad,#dc2626)}.rb.none{fill:var(--line)}
      .rumkey{display:flex;flex-wrap:wrap;gap:16px;margin-top:8px;font-size:12px;color:var(--mut)}.rumkey i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
      .rumkey i.rb.good{background:var(--ok,#16a34a)}.rumkey i.rb.ok{background:var(--warn,#f59e0b)}.rumkey i.rb.poor{background:var(--bad,#dc2626)}
      .share{height:6px;border-radius:3px;background:var(--sub)}.share i{display:block;height:100%;border-radius:3px;background:var(--brand,#f5b700)}
    </style>`,
  );
}
