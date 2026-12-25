import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { formFoot, sectionTabs } from './pages.kit';
import type { User } from './auth';
import type { Db } from './db';
import {
  BOARD_FILTERS,
  CHECK_FILTERS,
  FILTER_REACH,
  BOARD_RANGES,
  BoardError,
  QUERY_VIEWS,
  STAT_METRICS,
  WIDGET_TYPES,
  listBoards,
  loadBoard,
  readWidgets,
  saveBoard,
  widgetData,
  widgetsFromForm,
  type BoardFilters,
  type Widget,
  type WidgetData,
  type WidgetType,
} from './boards';
import { ichart, type ChartSpec } from './charts';
import { MEASURES, SOURCES, STAT_LABELS, statsFor } from './explore';
import { fmtValue } from './explorepage';
import { markers } from './mappage';
import { mapPosition } from './regions';
import { can } from './permissions';
import { fmtMs, html, layout, raw, when, type Raw, type Input } from './views';
import type { BoardRow, CheckRow, SloRow } from './dbtypes';
import { param } from './input';

const TYPE_NAME: Record<WidgetType, string> = {
  stat: 'Number',
  chart: 'Chart',
  query: 'Any measure',
  status: 'Check list',
  map: 'Map',
  agents: 'Agent health',
  alerts: 'Alerts',
  slo: 'SLO',
  text: 'Note',
};
const CHART_METRICS: Array<[string, string]> = [
  ['total', 'Transaction time'],
  ['requests', 'Requests per run'],
  ['failed_requests', 'Failed requests per run'],
  ['vital:lcp_ms', 'LCP'],
  ['vital:cls', 'CLS'],
  ['vital:inp_ms', 'INP'],
  ['vital:fcp_ms', 'FCP'],
  ['vital:ttfb_ms', 'TTFB'],
];
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

const STARTER: Widget[] = [
  { type: 'stat', title: 'Availability', w: 1, metric: 'availability', range: 'board' },
  { type: 'stat', title: 'p95 response time', w: 1, metric: 'p95', range: 'board' },
  { type: 'stat', title: 'Failed runs', w: 1, metric: 'failed', range: 'board' },
  { type: 'alerts', title: 'Alerts', w: 1 },
  { type: 'status', title: 'Checks', w: 2 },
];

const pctTxt = (v: number | null) =>
  v === null
    ? '–'
    : `${v >= 99 && v < 100 ? Math.floor(v * 100) / 100 : Math.round(v * 100) / 100}%`;
const delta = (now: number | null, prev: number | null, invert: boolean): Raw | string => {
  if (now === null || prev === null || prev === 0) return '';
  const d = ((now - prev) / prev) * 100;
  if (Math.abs(d) < 3) return html`<span class="mut">steady</span>`;
  const worse = invert ? d < 0 : d > 0;
  return html`<span class="${worse ? 'worse' : 'better'}">${d > 0 ? '▲' : '▼'} ${Math.abs(Math.round(d))}%</span>`;
};

/** The Explore address of a query widget's question, over the board's period. */
const exploreLink = (query: string, range: string, extra: Record<string, string> = {}) => {
  const p = new URLSearchParams(query);
  p.set('range', range);
  for (const [k, v] of Object.entries(extra)) if (!p.has(k)) p.set(k, v);
  return `/explore?${p.toString()}`;
};

/** The default title of a query widget: its measure, how it is summed up, and the split. */
/** What the active filters narrow, in a sentence: the check filters reach everything about checks, the others only their own data. */
export function filterNote(active: Array<keyof BoardFilters>): string {
  const name = (k: keyof BoardFilters) => BOARD_FILTERS.find(([x]) => x === k)![1];
  const checks = active.filter((k) => CHECK_FILTERS.includes(k)).map(name);
  const parts: string[] = [];
  if (checks.length)
    parts.push(
      `${checks.join(' and ')} narrow${checks.length === 1 ? 's' : ''} every widget about checks`,
    );
  if (active.includes('website')) parts.push('Website narrows the real-user widgets');
  if (active.includes('devices')) parts.push('Device group narrows the device and app widgets');
  return `${parts.join('; ')}. Other widgets show everything.`;
}

export function queryTitle(query: string): string {
  const p = new URLSearchParams(query);
  const m = MEASURES[String(p.get('measure'))];
  if (!m) return 'Any measure';
  const stat = p.get('stat');
  const by = p.get('by');
  const split = by && by !== 'none' ? SOURCES[m.source].by[by]?.label.toLowerCase() : '';
  const st =
    stat && statsFor(m).length > 1
      ? `, ${STAT_LABELS[stat as keyof typeof STAT_LABELS].toLowerCase()}`
      : '';
  return `${m.label}${st}${split ? ` by ${split}` : ''}`;
}

function widgetBody(
  w: Widget,
  d: WidgetData | { error: string },
  ctx: { range: string; filters: BoardFilters },
): Raw {
  if ('error' in d) return html`<p class="mut">${d.error}</p>`;
  switch (d.type) {
    case 'query': {
      const r = d.result;
      const m = MEASURES[r.measure];
      const label = (k: string) => (BOARD_FILTERS.find(([x]) => x === k)?.[1] ?? k).toLowerCase();
      const fx = Object.fromEntries(
        d.filtered.map((k) => [
          FILTER_REACH[k as keyof BoardFilters][m.source] ?? k,
          ctx.filters[k as keyof BoardFilters] ?? '',
        ]),
      );
      const open = exploreLink(d.query, ctx.range, fx);
      const only = d.filtered.map((k) => `${label(k)} ${ctx.filters[k as keyof BoardFilters]}`);
      const notBy = d.ignored.map(label);
      const nothing = !r.total.n && r.total.value === null;
      const foot = html`<p class="mut bq-foot">${only.length ? `Only ${only.join(', ')} · ` : ''}${notBy.length ? html`<span title="This data has no ${notBy.join(' or ')}">Not narrowed by ${notBy.join(' or ')}</span> · ` : ''}<a href="${open}">Open in Explore</a></p>`;
      if (nothing) return html`<p class="mut">No data in this period.</p>${foot}`;
      if (d.view === 'number')
        return html`<div class="bstat"><span class="v">${fmtValue(r.total.value, r.unit)}</span><span class="l">${STAT_LABELS[r.stat]} · ${r.total.n.toLocaleString('en-US')} ${m.source === 'runs' ? 'runs' : m.source === 'rum' ? 'visits' : m.source === 'apps' ? 'minutes' : 'samples'}</span></div>${foot}`;
      if (d.view === 'top' && r.by !== 'none') {
        const top = r.groups.slice(0, 8);
        const max = Math.max(...top.map((g) => Math.abs(g.value ?? 0)), 0) || 1;
        return html`<table class="bt bq-top"><tbody>${top.map(
          (g) =>
            html`<tr><td><a href="${exploreLink(d.query, ctx.range, { ...fx, [r.by]: g.key })}">${g.label}</a><i class="bq-bar" style="width:${Math.max(2, (100 * Math.abs(g.value ?? 0)) / max)}%"></i></td><td class="n">${fmtValue(g.value, r.unit)}</td></tr>`,
        )}</tbody></table>${r.groups.length > top.length ? html`<p class="mut bq-foot">${r.groups.length - top.length} more in Explore</p>` : ''}${foot}`;
      }
      const spec: ChartSpec = {
        unit: r.unit,
        label: queryTitle(d.query),
        height: 170,
        bin: r.step,
        noLink: true,
        series: r.series.map((x, i) => ({
          id: x.key,
          label: r.by === 'none' ? m.label : x.label,
          color: `var(--s${i + 1})`,
          width: 2,
          points: x.points,
        })),
      };
      return html`${ichart(spec, html`<p class="mut">${r.series.length} series.</p>`)}${foot}`;
    }
    case 'map': {
      const { placed, unplaced } = markers(d.agents, !!d.check);
      if (!placed.length)
        return html`<p class="mut">No agent here has a location yet. <a href="/map">Map</a></p>`;
      const problems = placed.filter((x) => x.state === 'bad' || x.state === 'warn').length;
      return html`<div class="wmap bmap" role="img" aria-label="Map of ${placed.length} places"><div class="wstage"><div class="wmap-land"></div>${placed.map(
        (x) => {
          const pt = mapPosition(x.lat, x.lon);
          return html`<a class="mk s-${x.state}" href="/map${d.check ? `?check=${d.check}` : ''}#${x.id}" style="left:${pt.x}%;top:${pt.y}%" title="${x.place}: ${x.items.map((i, n) => html`${n ? '; ' : ''}${i.agent.name} ${i.note}`)}" aria-label="${x.place}">${x.items.length > 1 ? html`<b>${x.items.length}</b>` : ''}</a>`;
        },
      )}</div></div>
      <p class="mut bq-foot">${placed.length} place${placed.length === 1 ? '' : 's'}${problems ? html`, <span class="worse">${problems} with a problem</span>` : ', all healthy'}${unplaced.length ? ` · ${unplaced.length} without a location` : ''} · <a href="/map${d.check ? `?check=${d.check}` : ''}">Open the map</a></p>`;
    }
    case 'agents': {
      const off = d.total - d.online;
      return html`<div class="bstat ${off ? 'bad' : d.total ? 'ok' : ''}"><span class="v">${d.online} of ${d.total}</span><span class="l">agents online${d.disabled ? ` · ${d.disabled} disabled` : ''}</span></div>
      ${d.offline.length ? html`<ul class="bal">${d.offline.map((a) => html`<li><span class="dot bad"></span><a href="/agents?q=${encodeURIComponent(a.name)}"><b>${a.name}</b></a> <span class="mut">${a.site ?? ''}${a.site ? ' · ' : ''}${a.age === null ? 'never seen' : html`last seen ${when(new Date(Date.now() - a.age * 1000).toISOString())}`}</span></li>`)}</ul>` : ''}
      <p class="mut bq-foot">${off > d.offline.length ? html`<a href="/agents?f=offline">and ${off - d.offline.length} more offline</a> · ` : ''}<a href="/agents">Agents</a></p>`;
    }
    case 'stat': {
      const v = d.data.value;
      const m = d.metric;
      const shown =
        v === null
          ? '–'
          : m === 'availability'
            ? pctTxt(v)
            : m === 'p95' || m === 'p50'
              ? fmtMs(v)
              : Math.round(v).toLocaleString('en-US');
      const bad =
        (m === 'failed' && (v ?? 0) > 0) || (m === 'availability' && v !== null && v < 95);
      return html`<div class="bstat ${bad ? 'bad' : m === 'availability' && v !== null && v >= 99.5 ? 'ok' : ''}"><span class="v">${shown}</span><span class="l">last ${d.hours >= 48 ? `${Math.round(d.hours / 24)} days` : d.hours === 1 ? 'hour' : `${d.hours} hours`} ${delta(v, d.data.prev, m === 'availability')}</span></div>`;
    }
    case 'chart': {
      if (!d.part) return html`<p class="mut">The check this chart drew has been deleted.</p>`;
      const spec = {
        unit: d.part.unit,
        label: `${d.name}: ${d.part.label}`,
        height: 170,
        bin: d.part.bin,
        check: w.check,
        series: d.part.series,
        marks: d.part.marks,
      };
      return html`<div class="mut" style="font-size:12.5px;margin-bottom:4px">${d.name} · ${d.part.label}</div>${ichart(spec, html`<p class="mut">${d.part.series.length} series.</p>`)}`;
    }
    case 'status':
      return d.rows.length
        ? html`<table class="bt"><tbody>${d.rows.map((r) => html`<tr><td><a href="/checks/${r.id}"><span class="dot ${!r.enabled ? 'off' : r.last_status === 'failed' ? 'bad' : r.last_status ? 'ok' : 'off'}"></span> ${r.name}</a></td><td class="n mut">${r.last_ms === null ? '' : fmtMs(r.last_ms)}</td><td class="n">${pctTxt(r.avail)}</td></tr>`)}</tbody></table>${d.more ? html`<p class="mut" style="margin:6px 0 0"><a href="/checks">…and ${d.more} more</a></p>` : ''}`
        : html`<p class="mut">No checks match.</p>`;
    case 'alerts':
      return d.firing.length
        ? html`<ul class="bal">${d.firing.map((f) => html`<li><span class="dot bad"></span><b>${f.rule}</b> <span class="mut">${f.check} · ${f.agent} · since ${when(f.since)}${f.acked ? ' · acknowledged' : ''}</span></li>`)}</ul><p class="mut" style="margin:6px 0 0"><a href="/alerts">All alerts</a></p>`
        : html`<p><span class="dot ok"></span> Nothing is firing.</p><p class="mut" style="margin:6px 0 0">${d.events} alert${d.events === 1 ? '' : 's'} fired in this period · <a href="/alerts">Alerts</a></p>`;
    case 'slo':
      if ('missing' in d) return html`<p class="mut">This SLO has been deleted.</p>`;
      return html`<div class="bstat ${d.state === 'breached' ? 'bad' : d.state === 'healthy' ? 'ok' : ''}"><span class="v">${d.sli === null ? '–' : `${d.sli}%`}</span><span class="l">${d.name} · ${d.state}${d.level !== 'ok' ? ` · ${d.level === 'fast' ? 'fast' : 'slow'} burn` : ''}</span></div>
        <div class="mut" style="font-size:12.5px">${d.objective}% over ${d.window_days} days · ${d.scope} · ${d.left === null ? 'no data yet' : `${d.left}% of the error budget left`}</div>`;
    default:
      return html`<div class="btext">${w.text}</div>`;
  }
}

const rangeLabel = (r: string) => BOARD_RANGES[r]?.label ?? r;

function viewPage(
  u: User,
  b: { id: string; name: string; updated_at: Date; created_by: string },
  widgets: Array<{ w: Widget; d: WidgetData | { error: string } }>,
  range: string,
  refresh: number,
  filters: BoardFilters,
  options: Record<keyof BoardFilters, string[]>,
): string {
  const edit = can(u, 'checks.edit');
  const fq = BOARD_FILTERS.filter(([k]) => filters[k])
    .map(([k]) => `&${k}=${encodeURIComponent(filters[k]!)}`)
    .join('');
  const q = (r: string, f = refresh) => `?range=${r}${f ? `&refresh=${f}` : ''}${fq}`;
  const active = BOARD_FILTERS.filter(([k]) => filters[k]);
  const filterBar = html`<form method="get" class="bfilters" aria-label="Narrow the whole board"><input type="hidden" name="range" value="${range}">${refresh ? html`<input type="hidden" name="refresh" value="${refresh}">` : ''}
    ${BOARD_FILTERS.filter(([k]) => options[k].length || filters[k]).map(
      ([k, l]) =>
        html`<label class="fld"><span>${l}</span><select name="${k}" onchange="this.form.submit()"><option value="">Any</option>${[...new Set([...(filters[k] ? [filters[k]!] : []), ...options[k]])].map((v) => html`<option value="${v}" ${v === filters[k] ? raw('selected') : ''}>${v}</option>`)}</select></label>`,
    )}${active.length ? html`<a class="btn sm" href="/boards/${b.id}?range=${range}${refresh ? `&refresh=${refresh}` : ''}">Clear</a>` : ''}<noscript><button class="sm">Apply</button></noscript></form>
    ${active.length ? html`<p class="mut bfilter-note">${filterNote(active.map(([k]) => k))}</p>` : ''}`;
  return layout(
    b.name,
    u,
    '/boards',
    html`
    <div class="head"><div><h1>${b.name}</h1><div class="sub">Last ${rangeLabel(range)}. ${widgets.length ? '' : 'This board has no widgets yet.'}</div></div>
      <div class="inl"><div class="seg" aria-label="Time range">${Object.keys(BOARD_RANGES).map((r) => html`<a href="/boards/${b.id}${q(r)}" class="${r === range ? 'on' : ''}">${rangeLabel(r)}</a>`)}</div>
        <select aria-label="Refresh" onchange="location.search='?range=${range}${fq}&refresh='+this.value" style="width:auto">${[
          [0, 'No refresh'],
          [30, 'Every 30 s'],
          [60, 'Every minute'],
          [300, 'Every 5 min'],
        ].map(
          ([v, l]) =>
            html`<option value="${v}" ${v === refresh ? raw('selected') : ''}>${l}</option>`,
        )}</select>
        ${edit && widgets.length ? html`<button type="button" class="btn" data-arrange hidden>Arrange</button>` : ''}${edit ? html`<a class="btn" href="/boards/${b.id}/edit">Edit</a>` : ''}<a class="btn" href="/boards">All boards</a></div></div>
    ${widgets.length ? filterBar : ''}
    ${
      widgets.length
        ? html`${edit ? html`<div class="arrange-bar" hidden role="status"><span>Drag a widget to move it and drag its right edge to make it wider or narrower. With the keyboard: arrows move the focused widget, + and − change its width.</span> <span class="mut" data-arrange-msg></span><button type="button" class="btn pri sm" data-arrange-save>Save layout</button><button type="button" class="btn sm" data-arrange-cancel>Cancel</button></div>` : ''}<div class="board" data-board="${b.id}">${widgets.map(({ w, d }, i) => html`<section class="bw w${w.w}" data-i="${i}" data-w="${w.w}"><h3>${w.title || (w.type === 'stat' && w.metric ? STAT_METRICS[w.metric as keyof typeof STAT_METRICS] : w.type === 'query' ? queryTitle(w.query ?? '') : TYPE_NAME[w.type])}</h3>${widgetBody(w, d, { range, filters })}</section>`)}</div>`
        : html`<div class="card empty"><b>An empty board</b>${edit ? html`<a class="btn pri" href="/boards/${b.id}/edit">Add widgets</a>` : ''}</div>`
    }
    ${edit && widgets.length ? html`<script src="/assets/boardarrange.js" defer></script>` : ''}
    ${refresh ? raw(`<script>setTimeout(function r(){if(document.querySelector('.board.arranging'))return setTimeout(r,5000);location.reload()},${refresh * 1000});</script>`) : ''}`,
  );
}

type Named = Pick<CheckRow | SloRow, 'id' | 'name'>;
type BoardListRow = Pick<BoardRow, 'id' | 'name' | 'updated_at'> & { widgets: number };

function listPage(u: User, boards: BoardListRow[], err?: string): string {
  const edit = can(u, 'checks.edit');
  return layout(
    'Boards',
    u,
    '/boards',
    html`
    <div class="head"><div><h1>Boards</h1><div class="sub">Your own dashboards: pick the numbers, charts and lists that matter to a team, a service or a wall display.</div></div></div>
    ${sectionTabs(u, '/boards')}
    ${err ? html`<div class="err" role="alert">${err}</div>` : ''}
    ${
      boards.length
        ? html`<div class="card flush"><table><thead><tr><th style="padding-left:18px">Board</th><th>Widgets</th><th>Updated</th></tr></thead><tbody>${boards.map((b) => html`<tr><td style="padding-left:18px"><a href="/boards/${b.id}"><b>${b.name}</b></a></td><td>${b.widgets}</td><td class="mut">${when(b.updated_at)}</td></tr>`)}</tbody></table></div>`
        : html`<div class="card empty"><b>No boards yet</b>${edit ? 'Create one below, from a starting point or from nothing.' : ''}</div>`
    }
    ${
      edit
        ? html`<div class="card"><h2 style="margin-top:0">New board</h2><form method="post" action="/boards" class="inl"><input type="text" name="name" placeholder="Name, e.g. Storefront" required maxlength="80" style="width:260px">
      <select name="start" aria-label="Start from" style="width:auto"><option value="starter">Start with the basics</option><option value="blank">Start empty</option></select> <button class="pri">Create</button></form></div>`
        : ''
    }`,
  );
}

function editor(
  u: User,
  b: { id?: string; name: string; widgets: Widget[] },
  o: { checks: Named[]; slos: Named[]; err?: string },
): string {
  const sel = (v: unknown, cur: unknown) =>
    String(v) === String(cur ?? '') ? raw('selected') : '';
  const card = (w: Widget) => html`<div class="wcard" data-card>
    <div class="wtop"><select name="w_type" aria-label="Type">${WIDGET_TYPES.map((t) => html`<option value="${t}" ${sel(t, w.type)}>${TYPE_NAME[t]}</option>`)}</select>
      <input type="text" name="w_title" value="${w.title}" placeholder="Title" maxlength="80" aria-label="Title" class="grow">
      <select name="w_w" aria-label="Width"><option value="1" ${sel(1, w.w)}>narrow</option><option value="2" ${sel(2, w.w)}>wide</option><option value="3" ${sel(3, w.w)}>full width</option></select>
      <button type="button" class="sm" data-up aria-label="Move up">↑</button><button type="button" class="sm" data-down aria-label="Move down">↓</button><button type="button" class="sm dng" data-rm aria-label="Remove">×</button></div>
    <div class="wfields">
      <div data-t="stat status map"><label>Which checks</label><select name="w_check"><option value="">All checks</option>${o.checks.map((c) => html`<option value="${c.id}" ${sel(c.id, w.check)}>${c.name}</option>`)}</select></div>
      <div data-t="chart"><label>Check</label><select name="w_check2" data-check2><option value="">Choose…</option>${o.checks.map((c) => html`<option value="${c.id}" ${sel(c.id, w.type === 'chart' ? w.check : '')}>${c.name}</option>`)}</select></div>
      <div data-t="stat status"><label>…or a group</label><input type="text" name="w_group" value="${w.group ?? ''}" maxlength="60" placeholder="Parts site"></div>
      <div data-t="stat status"><label>…or a tag</label><input type="text" name="w_tag" value="${w.tag ?? ''}" maxlength="30" placeholder="prod"></div>
      <div data-t="stat"><label>Show</label><select name="w_smetric">${Object.entries(STAT_METRICS).map(([k, l]) => html`<option value="${k}" ${sel(k, w.metric)}>${l}</option>`)}</select></div>
      <div data-t="stat"><label>Over</label><select name="w_range"><option value="board" ${sel('board', w.range ?? 'board')}>the board's period</option>${Object.entries(BOARD_RANGES).map(([k, r]) => html`<option value="${k}" ${sel(k, w.range)}>${r.label}</option>`)}</select></div>
      <div data-t="chart"><label>Draw</label><select name="w_cmetric">${CHART_METRICS.map(([k, l]) => html`<option value="${k}" ${sel(k, w.metric)}>${l}</option>`)}</select></div>
      <div data-t="query" class="wide"><label>Question</label><input type="text" name="w_query" value="${w.query ?? ''}" maxlength="2000" placeholder="measure=net:loss&amp;stat=max&amp;by=site" aria-label="Explore query">
        <p class="mut" style="margin:4px 0 0;font-size:12.5px">Set it up in <a href="/explore" target="_blank">Explore</a> and choose <b>Add to a board</b>, or paste its address here. Packet loss, jitter, phases, web vitals, real users, devices and apps are all there. The board gives the time.</p></div>
      <div data-t="query"><label>Show as</label><select name="w_view">${Object.entries(QUERY_VIEWS).map(([k, l]) => html`<option value="${k}" ${sel(k, w.view ?? 'chart')}>${l}</option>`)}</select></div>
      <div data-t="slo"><label>SLO</label><select name="w_slo"><option value="">Choose…</option>${o.slos.map((s) => html`<option value="${s.id}" ${sel(s.id, w.slo)}>${s.name}</option>`)}</select></div>
      <div data-t="text" class="wide"><label>Text</label><textarea name="w_text" rows="3" maxlength="1000" placeholder="Runbook: https://wiki.example.com/storefront">${w.text ?? ''}</textarea></div>
    </div></div>`;
  return layout(
    b.id ? `Edit ${b.name}` : 'New board',
    u,
    '/boards',
    html`
    <div class="head"><div><h1>${b.id ? `Edit ${b.name}` : 'New board'}</h1><div class="sub">Add widgets and order them with the arrows, or arrange them on the board itself by dragging. A board holds up to 24.</div></div>${b.id ? html`<a class="btn" href="/boards/${b.id}">Back to the board</a>` : ''}</div>
    ${o.err ? html`<div class="err" role="alert">${o.err}</div>` : ''}
    <form method="post" action="${b.id ? `/boards/${b.id}` : '/boards'}" id="boardform"><div class="card"><label>Name</label><input type="text" name="name" value="${b.name}" required maxlength="80"></div>
      <div id="wlist">${b.widgets.map(card)}</div>
      <p><span class="mut">Add:</span> ${WIDGET_TYPES.map((t) => html`<button type="button" class="sm" data-add="${t}">${TYPE_NAME[t]}</button> `)}</p>
      ${formFoot({
        del: b.id
          ? {
              action: `/boards/${b.id}/delete`,
              title: 'Delete this board?',
              text: 'The board and its widgets are removed.',
              ok: 'Delete board',
            }
          : undefined,
        cancel: b.id ? `/boards/${b.id}` : '/boards',
        save: b.id ? 'Save board' : 'Create board',
      })}</form>
    <template id="wtpl">${card({ type: 'stat', title: '', w: 1 })}</template><script src="/assets/boards.js" defer></script>`,
  );
}

export function registerBoards(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const extras = async (org: string) => ({
    checks: (await db.query('SELECT id, name FROM checks WHERE org_id = $1 ORDER BY name', [org]))
      .rows,
    slos: (await db.query('SELECT id, name FROM slos WHERE org_id = $1 ORDER BY name', [org])).rows,
  });
  const filterOptions = async (org: string): Promise<Record<keyof BoardFilters, string[]>> => {
    const col = async (sql: string) =>
      (await db.query<{ v: string }>(sql, [org])).rows
        .map((r) => r.v)
        .filter(Boolean)
        .slice(0, 300);
    const [site, agent, group, tag, website, devices] = await Promise.all([
      col(
        `SELECT DISTINCT COALESCE(NULLIF(site, ''), '(no site)') AS v FROM agents WHERE org_id = $1 AND NOT system ORDER BY 1`,
      ),
      col(`SELECT name AS v FROM agents WHERE org_id = $1 AND NOT system ORDER BY lower(name)`),
      col(
        `SELECT DISTINCT COALESCE(NULLIF(group_name, ''), '(no group)') AS v FROM checks WHERE org_id = $1 ORDER BY 1`,
      ),
      col(
        `SELECT DISTINCT unnest(CASE WHEN cardinality(tags) > 0 THEN tags ELSE ARRAY['(no tag)'] END) AS v FROM checks WHERE org_id = $1 ORDER BY 1`,
      ),
      col(`SELECT name AS v FROM rum_sites WHERE org_id = $1 ORDER BY lower(name)`),
      col(
        `SELECT DISTINCT COALESCE(NULLIF(group_name, ''), '(no group)') AS v FROM endpoints WHERE org_id = $1 ORDER BY 1`,
      ),
    ]);
    return { site, agent, group, tag, website, devices };
  };
  const parse = async (req: FastifyRequest) => {
    const b = req.body as Input;
    const items = widgetsFromForm(b);
    // chart widgets keep their check in w_check2 (a separate select), every other kind in w_check
    const checks2 = Array.isArray(b.w_check2)
      ? (b.w_check2 as string[])
      : b.w_check2 === undefined
        ? []
        : [String(b.w_check2)];
    const merged = items.map((it, i) => {
      const x = it as Record<string, unknown>;
      return x.type === 'chart'
        ? {
            ...x,
            check: checks2[i],
            metric:
              (Array.isArray(b.w_cmetric) ? (b.w_cmetric as string[])[i] : b.w_cmetric) ?? 'total',
          }
        : {
            ...x,
            metric:
              (Array.isArray(b.w_smetric) ? (b.w_smetric as string[])[i] : b.w_smetric) ??
              'availability',
          };
    });
    return { name: String(b.name ?? ''), widgets: await readWidgets(db, U(req).orgId, merged) };
  };

  ui.get('/boards', async (req, reply) =>
    page(reply, listPage(U(req), await listBoards(db, U(req).orgId))),
  );
  ui.post('/boards', async (req, reply) => {
    try {
      const b = req.body as Input;
      if (b.start !== undefined && b.w_type === undefined) {
        // the list page: a name and a starting point
        const id = await saveBoard(
          db,
          U(req).orgId,
          String(b.name ?? ''),
          b.start === 'blank' ? [] : STARTER,
          U(req).name,
        );
        return reply.redirect(`/boards/${id}${b.start === 'blank' ? '/edit' : ''}`);
      }
      const p = await parse(req);
      return reply.redirect(
        `/boards/${await saveBoard(db, U(req).orgId, p.name, p.widgets, U(req).name)}`,
      );
    } catch (e) {
      if (e instanceof BoardError)
        return page(
          reply.code(e.status),
          listPage(U(req), await listBoards(db, U(req).orgId), e.message),
        );
      throw e;
    }
  });
  ui.get('/boards/:id', async (req, reply) => {
    const b = await loadBoard(db, U(req).orgId, param(req, 'id'));
    if (!b) return reply.code(404).send('Board not found');
    const q = req.query as Input;
    const range = BOARD_RANGES[String(q.range)] ? String(q.range) : '24h';
    const refresh = [30, 60, 300].includes(Number(q.refresh)) ? Number(q.refresh) : 0;
    const filters: BoardFilters = {};
    for (const [k] of BOARD_FILTERS) {
      const v = String(q[k] ?? '')
        .trim()
        .slice(0, 120);
      if (v) filters[k] = v;
    }
    const out = await Promise.all(
      (b.widgets ?? []).map(async (w) => ({
        w,
        d: await widgetData(db, U(req).orgId, w, BOARD_RANGES[range].hours, filters).catch(
          (e: Error) => ({
            error: `Could not load this widget: ${e.message}`,
          }),
        ),
      })),
    );
    return page(
      reply,
      viewPage(U(req), b, out, range, refresh, filters, await filterOptions(U(req).orgId)),
    );
  });
  // from Explore: the question on the page becomes a widget at the end of a board
  ui.post('/boards/add', async (req, reply) => {
    const body = req.body as Input;
    const b = await loadBoard(db, U(req).orgId, String(body.board ?? ''));
    if (!b) return reply.code(404).send('Board not found');
    try {
      const widgets = await readWidgets(db, U(req).orgId, [
        ...(b.widgets ?? []),
        {
          type: 'query',
          title: String(body.title ?? ''),
          w: body.view === 'number' ? 1 : 2,
          query: String(body.query ?? ''),
          view: String(body.view ?? 'chart'),
        },
      ]);
      await saveBoard(db, U(req).orgId, b.name, widgets, U(req).name, b.id);
      return reply.redirect(`/boards/${b.id}`);
    } catch (e) {
      if (e instanceof BoardError) return reply.code(e.status).send(e.message);
      throw e;
    }
  });
  ui.get('/boards/:id/edit', async (req, reply) => {
    const b = await loadBoard(db, U(req).orgId, param(req, 'id'));
    if (!b) return reply.redirect('/boards');
    return page(reply, editor(U(req), b, await extras(U(req).orgId)));
  });
  ui.post('/boards/:id', async (req, reply) => {
    const id = param(req, 'id');
    const b = await loadBoard(db, U(req).orgId, id);
    if (!b) return reply.redirect('/boards');
    try {
      const p = await parse(req);
      await saveBoard(db, U(req).orgId, p.name, p.widgets, U(req).name, id);
      return reply.redirect(`/boards/${id}`);
    } catch (e) {
      if (e instanceof BoardError)
        return page(
          reply.code(e.status),
          editor(
            U(req),
            { id, name: String((req.body as Input).name ?? b.name), widgets: b.widgets },
            { ...(await extras(U(req).orgId)), err: e.message },
          ),
        );
      throw e;
    }
  });
  // the board's layout from Arrange: each widget's place and width, nothing else changes
  ui.post('/boards/:id/layout', async (req, reply) => {
    const id = param(req, 'id');
    const b = await loadBoard(db, U(req).orgId, id);
    if (!b) return reply.code(404).send({ error: 'This board is gone.' });
    const widgets = b.widgets ?? [];
    const parts = String((req.body as Input).layout ?? '')
      .split(',')
      .filter(Boolean)
      .map((s) => s.split(':').map(Number) as [number, number]);
    const seen = new Set(parts.map(([i]) => i));
    if (
      parts.length !== widgets.length ||
      seen.size !== widgets.length ||
      parts.some(([i, w]) => !Number.isInteger(i) || !widgets[i] || ![1, 2, 3].includes(w))
    )
      return reply
        .code(409)
        .send({ error: 'The board changed since this page was opened. Reload it and try again.' });
    await saveBoard(
      db,
      U(req).orgId,
      b.name,
      parts.map(([i, w]) => ({ ...widgets[i]!, w: w as Widget['w'] })),
      U(req).name,
      id,
    );
    return { ok: true };
  });
  ui.post('/boards/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM boards WHERE id = $1 AND org_id = $2', [id, U(req).orgId]);
    return reply.redirect('/boards');
  });
}

/** The same boards through the API, so they can be kept as code. */
export function registerBoardsApi(
  api: FastifyInstance,
  db: Db,
  org: (req: FastifyRequest) => string,
  actor: (req: FastifyRequest) => string,
): void {
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });
  const wrap = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof BoardError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
  };
  api.get('/boards', async (req) => ({
    boards: (await listBoards(db, org(req))).map((b) => ({
      id: b.id,
      name: b.name,
      widgets: Number(b.widgets),
      updated_at: b.updated_at,
    })),
  }));
  api.get('/boards/:id', async (req, reply) => {
    const b = await loadBoard(db, org(req), param(req, 'id'));
    return b
      ? { id: b.id, name: b.name, widgets: b.widgets, updated_at: b.updated_at }
      : notFound(reply);
  });
  api.post('/boards', async (req, reply) =>
    wrap(reply, async () => {
      const b = (req.body ?? {}) as Input;
      return reply.code(201).send({
        id: await saveBoard(
          db,
          org(req),
          String(b.name ?? ''),
          await readWidgets(db, org(req), b.widgets ?? []),
          actor(req),
        ),
      });
    }),
  );
  api.put('/boards/:id', async (req, reply) =>
    wrap(reply, async () => {
      const id = param(req, 'id');
      if (!(await loadBoard(db, org(req), id))) return notFound(reply);
      const b = (req.body ?? {}) as Input;
      return {
        id: await saveBoard(
          db,
          org(req),
          String(b.name ?? ''),
          await readWidgets(db, org(req), b.widgets ?? []),
          actor(req),
          id,
        ),
      };
    }),
  );
  api.delete('/boards/:id', async (req, reply) => {
    const id = param(req, 'id');
    return isUuid(id) &&
      ((await db.query('DELETE FROM boards WHERE id = $1 AND org_id = $2', [id, org(req)]))
        .rowCount ?? 0) > 0
      ? reply.code(204).send()
      : notFound(reply);
  });
}
