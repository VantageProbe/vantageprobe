import type { User } from './auth';
import { ichart, type ChartSpec } from './charts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  filterOptions,
  MEASURES,
  parseQuery,
  QueryError,
  runQuery,
  toCsv,
  RANGES,
  SOURCES,
  STAT_LABELS,
  statsFor,
  type Query,
  type QueryResult,
  type Source,
  type Unit,
} from './explore';
import { listBoards, QUERY_VIEWS } from './boards';
import { head } from './pages.kit';
import { can } from './permissions';
import type { UiKit } from './uikit';
import { fmtMs, html, layout } from './views';

/** Where a click on a group goes next: filter by it and split by the dimension below it. */
const DRILL: Record<Source, Record<string, string>> = {
  runs: {
    check: 'agent',
    agent: 'check',
    site: 'agent',
    region: 'site',
    provider: 'region',
    group: 'check',
    type: 'check',
    tag: 'check',
    environment: 'check',
  },
  rum: {
    site: 'page',
    page: 'device',
    device: 'browser',
    browser: 'os',
    os: 'connection',
    connection: 'page',
  },
  devices: {
    group: 'device',
    connection: 'device',
    ssid: 'device',
    isp: 'device',
    os: 'device',
    device: 'connection',
  },
  apps: { app: 'device', group: 'app', device: 'app' },
};

/** A value in its unit, short. */
export function fmtValue(v: number | null, unit: Unit): string {
  if (v === null || !Number.isFinite(v)) return '–';
  if (unit === 'ms') return fmtMs(v);
  if (unit === 'pct') return `${v >= 99 ? (Math.floor(v * 100) / 100).toFixed(2) : v.toFixed(1)}%`;
  if (unit === 'score') return v < 1 ? v.toFixed(3) : v.toFixed(1);
  return Math.round(v).toLocaleString('en-US');
}

const COUNTED: Record<Source, [string, string]> = {
  runs: ['run', 'runs'],
  rum: ['visit', 'visits'],
  devices: ['sample', 'samples'],
  apps: ['minute', 'minutes'],
};

export interface ExploreState {
  q: Query;
  range: string;
  result: QueryResult;
  options: Record<string, Array<{ value: string; label: string }>>;
  /** Only the checks' numbers (a person limited to some groups of checks). */
  runsOnly: boolean;
  /** The team's boards, when this person may add to them. */
  boards?: Array<{ id: string; name: string }>;
  /** How many days this source is kept, when that is shorter than the ranges on offer, and the setting that changes it. */
  keptDays?: number;
  keptSetting?: string;
}

/** The query as URL parameters, with some of it changed. */
export function queryString(
  s: Pick<ExploreState, 'q' | 'range'>,
  change: Record<string, string | null> = {},
): string {
  const p = new URLSearchParams();
  const base: Record<string, string> = {
    measure: s.q.measure,
    stat: s.q.stat ?? '',
    by: s.q.by ?? 'none',
  };
  if (s.range) base.range = s.range;
  else {
    base.from = s.q.from.toISOString();
    base.to = s.q.to.toISOString();
  }
  for (const [k, v] of Object.entries(base)) if (v && !(k in change)) p.set(k, v);
  for (const [k, vals] of Object.entries(s.q.filters ?? {}))
    if (!(k in change)) for (const v of vals) p.append(k, v);
  for (const [k, v] of Object.entries(change)) if (v !== null && v !== '') p.set(k, v);
  if ('range' in change) {
    p.delete('from');
    p.delete('to');
  }
  return p.toString();
}

export function explorePage(u: User, d: ExploreState): string {
  const { q, result: r } = d;
  const m = MEASURES[q.measure];
  const src = SOURCES[m.source];
  const qs = (c: Record<string, string | null> = {}) => queryString(d, c);
  const [one, many] = COUNTED[m.source];
  const counted = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  const statLabel = STAT_LABELS[r.stat];
  // a measure with one statistic (a count, a share) is named alone
  const title = statsFor(m).length > 1 ? `${m.label}, ${statLabel.toLowerCase()}` : m.label;
  const split = r.by !== 'none' ? src.by[r.by] : null;
  const sources = (Object.keys(SOURCES) as Source[]).filter((s) => !d.runsOnly || s === 'runs');

  const measureSelect = html`<label class="fld"><span>Measure</span><select name="measure" aria-label="Measure" onchange="this.form.stat.value='';this.form.submit()">${sources.map(
    (s) =>
      html`<optgroup label="${SOURCES[s].label}">${Object.entries(MEASURES)
        .filter(([, x]) => x.source === s)
        .map(
          ([id, x]) =>
            html`<option value="${id}" ${id === q.measure ? 'selected' : ''}>${x.label}</option>`,
        )}</optgroup>`,
  )}</select></label>`;
  const stats = statsFor(m);
  const statSelect =
    stats.length > 1
      ? html`<label class="fld"><span>As</span><select name="stat" aria-label="Statistic" onchange="this.form.submit()">${stats.map((s) => html`<option value="${s}" ${s === r.stat ? 'selected' : ''}>${STAT_LABELS[s]}</option>`)}</select></label>`
      : html`<input type="hidden" name="stat" value="${r.stat}">`;
  const bySelect = html`<label class="fld"><span>Split by</span><select name="by" aria-label="Split by" onchange="this.form.submit()"><option value="none">Nothing (one line)</option>${Object.entries(
    src.by,
  ).map(
    ([k, b]) => html`<option value="${k}" ${k === r.by ? 'selected' : ''}>${b.label}</option>`,
  )}</select></label>`;
  const filters = Object.entries(src.filters).map(([k, f]) => {
    const chosen = q.filters?.[k] ?? [];
    const opts = d.options[k] ?? [];
    const known = new Set(opts.map((o) => o.value));
    const extra = chosen.filter((v) => !known.has(v)).map((v) => ({ value: v, label: v }));
    return html`<label class="fld"><span>${f.label}</span><select name="${k}" aria-label="Only this ${f.label.toLowerCase()}" onchange="this.form.submit()"><option value="">Any</option>${[...extra, ...opts].map((o) => html`<option value="${o.value}" ${chosen.includes(o.value) ? 'selected' : ''}>${o.label}</option>`)}</select></label>`;
  });
  const active = Object.entries(q.filters ?? {}).filter(([, v]) => v.length);

  const rangeSeg = html`<div class="seg" aria-label="Time range">${Object.entries(RANGES).map(
    ([k, x]) =>
      html`<a href="/explore?${qs({ range: k })}" class="${k === d.range ? 'on' : ''}">${x.label}</a>`,
  )}</div>`;

  const spec: ChartSpec = {
    unit: r.unit,
    label: title,
    bin: r.step,
    noLink: true,
    height: 260,
    series: r.series.map((s, i) => ({
      id: s.key,
      label: split ? s.label : m.label,
      color: `var(--s${i + 1})`,
      width: 2,
      points: s.points,
    })),
  };
  const empty = !r.total.n && r.total.value === null;
  const nothing = {
    runs: 'No runs in this range. Checks that ran by hand or during maintenance are left out.',
    rum: 'No visits in this range. Add the snippet to a site under Real users to collect them.',
    devices: 'No device samples in this range. Enrol employee devices under Endpoints.',
    apps: 'No app traffic in this range. Choose the apps to watch under Endpoints, Apps.',
  }[m.source];

  const apiUrl = `/api/v1/org/query?${qs().replace(/%3A/g, ':')}`;
  const rows = r.groups.map((g, i) => {
    const next = DRILL[m.source][r.by];
    const drill = next ? `/explore?${qs({ [r.by]: g.key, by: next })}` : '';
    const open =
      r.by === 'check' && m.source === 'runs' ? `/checks/${encodeURIComponent(g.key)}` : '';
    const swatch =
      i < r.series.length
        ? html`<i class="swatch" style="background:var(--s${i + 1})" aria-hidden="true"></i>`
        : '';
    return html`<tr><td>${swatch}${drill ? html`<a href="${drill}" title="Only ${g.label}, split by ${src.by[next].label.toLowerCase()}">${g.label}</a>` : g.label}</td>
      <td class="n">${fmtValue(g.value, r.unit)}</td><td class="n mut">${counted(g.n)}</td>
      <td class="n">${open ? html`<a class="btn sm" href="${open}">Open check</a>` : ''}</td></tr>`;
  });

  return layout(
    'Explore',
    u,
    '/explore',
    html`
    ${head(
      'Explore',
      'Any measure, split any way, over any time. The API, the boards and this page give the same numbers.',
      rangeSeg,
    )}
    ${d.runsOnly ? html`<p class="note">Your access is limited to some groups of checks, so Explore answers about their checks only: real users and employee devices are not included.</p>` : ''}
    <form method="get" action="/explore" class="card explore-q">
      ${d.range ? html`<input type="hidden" name="range" value="${d.range}">` : html`<input type="hidden" name="from" value="${q.from.toISOString()}"><input type="hidden" name="to" value="${q.to.toISOString()}">`}
      <div class="explore-row">${measureSelect}${statSelect}${bySelect}</div>
      <div class="explore-row">${filters}</div>
      ${active.length ? html`<p class="mut" style="margin:8px 0 0">Only ${active.map(([k, v]) => `${src.filters[k].label.toLowerCase()} ${v.join(' or ')}`).join(', ')} · <a href="/explore?${qs(Object.fromEntries(active.map(([k]) => [k, null])))}">Clear filters</a></p>` : ''}
      <noscript><button class="sm">Show</button></noscript>
    </form>
    <div class="card explore-total">
      <div class="kpi"><span class="l">${title}</span><span class="v">${fmtValue(r.total.value, r.unit)}</span><span class="mut" style="font-size:12.5px">${empty ? 'no data' : `from ${counted(r.total.n)}`}${m.note ? ` · ${m.note}` : ''}${r.mode === 'rollup' ? (r.step >= 86400 ? ' · from daily summaries' : ' · from hourly summaries') : ''}</span></div>
    </div>
    ${
      d.keptDays && q.to.getTime() - q.from.getTime() > d.keptDays * 86400_000
        ? html`<p class="note">${SOURCES[m.source].label} are kept ${d.keptDays} days on this server, so this shows at most the last ${d.keptDays}. ${d.keptSetting ? html`An administrator can keep them longer with <span class="mono">${d.keptSetting}</span>.` : ''}</p>`
        : ''
    }
    ${
      empty
        ? html`<div class="card"><p class="mut" style="margin:0">${nothing}</p></div>`
        : html`<div class="card">
      <h2 style="margin-top:0">${m.label}${split ? html` <span class="mut" style="font-weight:400">by ${split.label.toLowerCase()}${r.groups.length > r.series.length ? `, the ${r.series.length} ${r.better === 'high' ? 'lowest' : 'highest'} of ${r.groups.length}` : ''}</span>` : ''}</h2>
      ${ichart(spec, html`<p class="mut">${r.series.length} series.</p>`)}
    </div>
    ${
      split
        ? html`<div class="card"><table><thead><tr><th>${split.label}</th><th class="n">${statsFor(m).length > 1 ? statLabel : m.label}</th><th class="n">Rests on</th><th></th></tr></thead><tbody>${rows}</tbody></table>
        <p class="mut" style="margin:8px 0 0">Worst first. Click a name to look only at it${DRILL[m.source][r.by] ? `, split by ${src.by[DRILL[m.source][r.by]].label.toLowerCase()}` : ''}.</p></div>`
        : ''
    }`
    }
    <div class="card explore-out"><a class="btn sm" href="/explore.csv?${qs({ top: '50' })}" download>Download CSV</a>
      ${can(u, 'alerts.edit') ? html`<a class="btn sm" href="/alerts/measures/new?query=${encodeURIComponent(qs())}">Alert on this</a>` : ''}
      <span class="mut">The same numbers from the API:</span> <code class="mono">GET ${apiUrl}</code></div>
    ${
      d.boards
        ? d.boards.length
          ? html`<form method="post" action="/boards/add" class="card explore-out explore-add"><b>Add to a board</b>
        <input type="hidden" name="query" value="${qs()}">
        <select name="board" aria-label="Board">${d.boards.map((b) => html`<option value="${b.id}">${b.name}</option>`)}</select>
        <select name="view" aria-label="Show as">${Object.entries(QUERY_VIEWS).map(([k, l]) => html`<option value="${k}" ${k === (split ? 'chart' : 'number') ? 'selected' : ''}>${l}</option>`)}</select>
        <button class="sm">Add</button><span class="mut">It follows the board's period and filters.</span></form>`
          : html`<p class="mut">To keep this question on a dashboard, <a href="/boards">create a board</a> first.</p>`
        : ''
    }
    `,
  );
}

/**
 * The query from the address, made to fit: a measure from another source drops the split, statistic and filters that do not apply.
 * People limited to some groups of checks only get the checks' numbers.
 */
export function fitQuery(raw: Record<string, unknown>, runsOnly: boolean): Record<string, unknown> {
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const out: Record<string, unknown> = { ...raw };
  let m = MEASURES[String(one(raw.measure) ?? '')];
  if (!m || (runsOnly && m.source !== 'runs')) {
    out.measure = 'duration';
    m = MEASURES.duration;
  }
  if (!statsFor(m).includes(String(one(raw.stat) ?? '') as never)) delete out.stat;
  if (!SOURCES[m.source].by[String(one(raw.by) ?? '')]) out.by = 'none';
  if (!raw.from && !RANGES[String(one(raw.range) ?? '')]) out.range = '24h';
  return out;
}

export function registerExplore(k: UiKit): void {
  const { ui, db, page, U, cfg } = k;
  // runs live on in the rollups for a year or more; visits and device data are deleted after their retention
  const keptOf = (s: Source): { keptDays?: number; keptSetting?: string } =>
    s === 'rum'
      ? { keptDays: cfg.rumRetentionDays, keptSetting: 'RUM_RETENTION_DAYS' }
      : s === 'devices' || s === 'apps'
        ? { keptDays: cfg.endpointRetentionDays, keptSetting: 'ENDPOINT_RETENTION_DAYS' }
        : {};
  const load = async (req: FastifyRequest, reply: FastifyReply) => {
    const u = U(req);
    const runsOnly = !!u.groups;
    const raw = fitQuery(req.query as Record<string, unknown>, runsOnly);
    let q: Query;
    try {
      q = parseQuery(raw);
    } catch (e) {
      if (e instanceof QueryError) {
        reply.code(400).send(e.message);
        return null;
      }
      throw e;
    }
    return { q, raw, runsOnly };
  };
  ui.get('/explore', async (req, reply) => {
    const l = await load(req, reply);
    if (!l) return reply;
    const u = U(req);
    const m = MEASURES[l.q.measure];
    const [result, options, boards] = await Promise.all([
      runQuery(db, u.orgId, l.q),
      filterOptions(db, u.orgId, m.source),
      can(u, 'checks.edit') && !u.groups ? listBoards(db, u.orgId) : Promise.resolve(undefined),
    ]);
    const range = l.raw.from ? '' : String(l.raw.range);
    return page(
      reply,
      explorePage(u, {
        q: l.q,
        range,
        result,
        options,
        runsOnly: l.runsOnly,
        boards: boards?.map((b) => ({ id: b.id, name: b.name })),
        ...keptOf(m.source),
      }),
    );
  });
  ui.get('/explore.csv', async (req, reply) => {
    const l = await load(req, reply);
    if (!l) return reply;
    const result = await runQuery(db, U(req).orgId, { ...l.q, top: 50 });
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header(
        'content-disposition',
        `attachment; filename="vantageprobe-${result.measure.replace(/[^a-z0-9_-]/gi, '-')}.csv"`,
      )
      .send(toCsv(result));
  });
}
