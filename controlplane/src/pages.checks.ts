import type { CheckRow } from './dbtypes';
import type { User } from './auth';
import { can } from './permissions';
import {
  ago,
  dot,
  fmtMs,
  html,
  icon,
  layout,
  raw,
  ribbon,
  ribbon24,
  type Slot,
  type Num,
  type Pt,
  type Input,
  tagChip,
} from './views';
import type { AgentRow, EnvironmentRow } from './dbtypes';
import {
  INTERVALS,
  TYPES,
  TYPE_HELP,
  TYPE_ABOUT,
  cfgv,
  flakyChip,
  head,
  newCheckBtn,
  pctTxt,
  proxyChoices,
  typeLabel,
} from './pages.kit';
import { settingsOf, type BrowserSettings } from './browsersettings';
import { BOARD_ORDER, type BoardState, type BoardStateName } from './checkboard';
import { apiBuilder } from './apibuilder';
import { browserSettingsFields, changedCount } from './pages.browsersettings';
import { qualityFields, qualitySet, qualitySummary } from './pages.qualityform';
import { msText } from './pages.alerts';

/** "30 seconds", "1 minute", "5 minutes", "1 hour", "2 hours": a run interval as the drop-down shows it. */
/** A browser check's own settings. An older check kept its proxy under Connection: it is shown (and saved again) as the browser setting it now is. */
const browserOwn = (config: Record<string, unknown> | null | undefined): BrowserSettings => {
  const own = settingsOf(config);
  return own.pw_proxy === undefined &&
    !own.pw_proxy_pac &&
    typeof config?.proxy === 'string' &&
    config.proxy
    ? { ...own, pw_proxy: config.proxy }
    : own;
};

export function everyLabel(s: number): string {
  const [n, unit] = s < 60 ? [s, 'second'] : s < 3600 ? [s / 60, 'minute'] : [s / 3600, 'hour'];
  const v = Number.isInteger(n) ? n : Number(n.toFixed(1));
  return `${v} ${unit}${v === 1 ? '' : 's'}`;
}

/** An agent as the overview's columns and counts read it. */
export type OverviewAgent = Pick<AgentRow, 'id' | 'name' | 'site' | 'enabled'> & {
  online: boolean;
};

/** The latest result of one check from one agent: a cell of the overview's grid. */
export interface OverviewCell {
  uid: string;
  check_id: string;
  name: string;
  type: string;
  agent_name: string;
  site: string | null;
  status: string;
  duration_ms: number | null;
  age: string;
}

/** How many locations a check ran from, how many failed, and the first few that did (the overview of a large fleet). */
export interface OverviewSummary {
  check_id: string;
  total: number;
  bad: number;
  bad_names: string[] | null;
}

/** An alert that is firing, and for which check and agent. */
export interface FiringAlert {
  rule: string;
  check: string;
  agent: string;
  since: Date;
}

/** The checks listed under the overview's grid: enough to name each and say whether it is on. */
export type OverviewCheck = Pick<CheckRow, 'id' | 'name' | 'type' | 'target' | 'enabled'>;

export function overviewPage(
  u: User,
  d: {
    agents: OverviewAgent[];
    matrix: OverviewCell[];
    summary?: OverviewSummary[];
    stats: { checks: number; success_pct: Num; failed: number };
    firing: FiringAlert[];
    hist?: Record<string, Pt[]>;
    hist24?: Record<string, Slot[]>;
    checks?: OverviewCheck[];
  },
) {
  const online = d.agents.filter((a) => a.online).length;
  const hist = d.hist ?? {};
  const enabled = d.agents.filter((a) => a.enabled);
  // a column only for an agent with a result to show: one that runs none of these checks would be a column of dashes
  const reporting = new Set(d.matrix.map((r) => r.agent_name));
  const withResults = enabled.filter((a) => reporting.has(a.name));
  const agents = withResults.length ? withResults : enabled;
  const wide = enabled.length > 8; // past this a column for each agent is wider than any screen, so each check shows how many locations pass instead
  const every = d.checks ?? [];
  const cell = new Map<string, OverviewCell>();
  for (const r of d.matrix) cell.set(`${r.check_id}|${r.agent_name}`, r);
  const sums = new Map((d.summary ?? []).map((r) => [r.check_id as string, r]));
  const state = (id: string): 'ok' | 'bad' | 'off' => {
    if (wide) {
      const r = sums.get(id);
      return !r ? 'off' : r.bad ? 'bad' : 'ok';
    }
    const rs = d.matrix.filter((r) => r.check_id === id);
    return !rs.length ? 'off' : rs.some((r) => r.status === 'failed') ? 'bad' : 'ok';
  };
  const failedChecks = every.filter((c) => c.enabled && state(c.id) === 'bad').length;
  // The table lists the checks that need a look first, and stops at a screenful or two; the Checks
  // page has the rest, with search.
  const LIMIT = 100;
  const checks =
    every.length > LIMIT
      ? [...every]
          .sort(
            (a, b) =>
              Number(state(b.id) === 'bad') - Number(state(a.id) === 'bad') ||
              String(a.name).localeCompare(String(b.name)),
          )
          .slice(0, LIMIT)
      : every;
  const sp = d.stats.success_pct;
  return layout(
    'Overview',
    u,
    '/',
    html`
    ${head('Overview', `${checks.filter((c) => c.enabled).length} checks measured from ${online} online agent${online === 1 ? '' : 's'}`, newCheckBtn(u))}
    ${
      !checks.length && !d.firing.length
        ? ''
        : d.firing.length
          ? html`<a class="banner bad" href="/alerts" style="text-decoration:none">${dot('bad')}<b>${d.firing.length} alert${d.firing.length === 1 ? '' : 's'} firing</b><span>${d.firing
              .slice(0, 3)
              .map((f) => `${f.rule} on ${f.check} from ${f.agent}`)
              .join('; ')}</span></a>`
          : html`<div class="banner ok">${dot('ok')}<b>No alerts firing</b><span>Everything you are measuring is inside its alert rules.</span></div>`
    }
    <div class="grid">
      <div class="kpi ${online === d.agents.length && d.agents.length ? 'ok' : online || !d.agents.length ? '' : 'bad'}"><span class="v">${online} / ${d.agents.length}</span><span class="l">Agents online</span></div>
      <div class="kpi ${failedChecks ? 'bad' : ''}"><span class="v">${failedChecks}</span><span class="l">Checks currently failing</span></div>
      <div class="kpi ${sp !== null && Number(sp) >= 99 ? 'ok' : ''}"><span class="v">${pctTxt(sp)}</span><span class="l">Success, last 24 hours</span></div>
      <div class="kpi"><span class="v">${d.stats.failed}</span><span class="l">Failed runs, last 24 hours</span></div>
    </div>
    <div class="card flush">
      ${
        checks.length
          ? html`<table class="matrix"><thead><tr><th>Check</th><th>Last 48 runs</th>${wide ? html`<th>Locations</th>` : agents.map((a) => html`<th class="n" title="${a.site}">${a.name}</th>`)}</tr></thead><tbody>
        ${checks.map(
          (c) => html`<tr>
          <td class="cn"><div class="sp" style="flex-wrap:nowrap;gap:12px">${dot(c.enabled ? state(c.id) : 'off')}
            <div class="nm"><a href="/checks/${c.id}"><b>${c.name}</b></a> ${c.enabled ? '' : html`<span class="badge muted">Paused</span>`}<div class="mut mono tg">${c.target}</div></div></div></td>
          <td class="rb">${d.hist24 ? ribbon24(d.hist24[c.id] ?? emptyDay()) : ribbon(hist[c.id] ?? [])}</td>
          ${
            wide
              ? html`<td>${(() => {
                  const r = sums.get(c.id);
                  return r
                    ? html`<a class="cell ${r.bad ? 'bad' : 'ok'}" href="/checks/${c.id}" style="display:inline-block">${r.total - r.bad} of ${r.total} passing</a>${r.bad ? html` <span class="mut">${(r.bad_names as string[]).join(', ')}${r.bad > 3 ? ` and ${r.bad - 3} more` : ''}</span>` : ''}`
                    : html`<span class="cell none">–</span>`;
                })()}</td>`
              : agents.map((a) => {
                  const r = cell.get(`${c.id}|${a.name}`);
                  return html`<td class="n">${r ? html`<a class="cell ${r.status === 'passed' ? 'ok' : 'bad'}" href="/runs/${r.uid}">${r.status === 'passed' ? fmtMs(r.duration_ms) : 'failed'}<small>${ago(r.age)}</small></a>` : html`<span class="cell none">–</span>`}</td>`;
                })
          }
        </tr>`,
        )}</tbody></table>${every.length > checks.length ? html`<p class="mut" style="padding:10px 18px;margin:0">Showing ${checks.length} of ${every.length} checks, those that need a look first. <a href="/checks">All checks</a></p>` : ''}`
          : html`<div class="start"><h2>Get started</h2>
        <ol class="steps">
          <li class="${online ? 'done' : ''}"><b>${online ? 'An agent is connected' : 'Connect an agent'}</b><span>${online ? `${online} online. Add more in other places to compare them.` : 'An agent runs the checks from where you want to measure. It connects out to this server, so nothing has to be opened to reach it.'}</span>${can(u, 'agents.edit') ? html`<a class="btn sm" href="/agents">${online ? 'Agents' : 'Add an agent'}</a>` : ''}</li>
          <li><b>Create a check</b><span>A web address, a port, a DNS name or a network path. It starts running within seconds.</span>${can(u, 'checks.edit') ? html`<a class="btn sm ${online ? 'pri' : ''}" href="/checks/new">New check</a>` : ''}</li>
          <li><b>Choose who to tell</b><span>Add a channel such as chat, email or a webhook, then a rule for when to use it.</span>${can(u, 'alerts.edit') ? html`<a class="btn sm" href="/alerts">Alerts</a>` : ''}</li>
        </ol></div>`
      }
    </div>`,
  );
}

/** A row of the checks list: the check itself, and what the list query works out for it. */
export type CheckListRow = CheckRow & {
  environment_name: string | null;
  agent_count: number;
  success_pct: string | null; // a percentage, as numeric text
  flaky_runs: number;
  runs_7d: number;
  last_status: string | null;
  last_age: string | null; // seconds, as numeric text
  fallbacks: number;
  in_maintenance: boolean;
};

/** A day with nothing in it: 48 empty half hours. */
const emptyDay = (): Slot[] => Array.from({ length: 48 }, () => ({ runs: 0, failed: 0 }));

export function checksPage(
  u: User,
  rows: CheckListRow[],
  hist: Record<string, Pt[]> = {},
  type = '',
  q = '',
  group = '',
  o: {
    tag?: string;
    envs?: Pick<EnvironmentRow, 'id' | 'name'>[];
    ok?: string;
    err?: string;
    page?: number;
    hist24?: Record<string, Slot[]>;
    /** Offer to load sample data (nothing of the team's own yet) or to remove it (it is loaded). */
    sample?: 'load' | 'remove';
    /** Where each check stands now (the status board), its filter and the order of the list. */
    board?: Map<string, BoardState>;
    state?: string;
    order?: string;
  } = {},
) {
  const tag = o.tag ?? '';
  const board = o.board ?? new Map<string, BoardState>();
  const stateOf = (id: string): BoardStateName => board.get(id)?.state ?? 'none';
  const STATES: Record<string, BoardStateName[]> = {
    problems: ['failing', 'partial'],
    failing: ['failing'],
    partial: ['partial'],
    passing: ['passing'],
    none: ['none'],
    maintenance: ['maintenance'],
    paused: ['paused'],
  };
  const state = STATES[o.state ?? ''] ? (o.state as string) : '';
  const byName = o.order === 'name';
  const types = TYPES;
  const groups = [...new Set(rows.map((c) => c.group_name).filter(Boolean))].sort() as string[];
  const tags = [...new Set(rows.flatMap((c) => (c.tags ?? []) as string[]))].sort();
  const shown = rows.filter(
    (c) =>
      (!type || c.type === type) &&
      (!group || c.group_name === group) &&
      (!tag || (c.tags ?? []).includes(tag)) &&
      (!q || `${c.name} ${c.target}`.toLowerCase().includes(q.toLowerCase())),
  );
  // counted before the state filter, so the board says how many of each there are in what the other filters show
  const counts: Record<BoardStateName, number> = {
    failing: 0,
    partial: 0,
    none: 0,
    passing: 0,
    maintenance: 0,
    paused: 0,
  };
  for (const c of shown) counts[stateOf(c.id)]++;
  const listed = (state ? shown.filter((c) => STATES[state].includes(stateOf(c.id))) : shown)
    // a status board: what needs a person first, then by name (the rows come by name)
    .map((c, i) => ({ c, i }))
    .sort(
      (a, b) =>
        (byName ? 0 : BOARD_ORDER[stateOf(a.c.id)] - BOARD_ORDER[stateOf(b.c.id)]) || a.i - b.i,
    )
    .map((x) => x.c);
  // a team with hundreds of checks sees them a page at a time; filters and search apply to all of
  // them first
  const PAGE = 100;
  const pages = Math.max(1, Math.ceil(listed.length / PAGE));
  const pageNo = Math.min(Math.max(1, Math.floor(o.page ?? 1)), pages);
  const visible = listed.slice((pageNo - 1) * PAGE, pageNo * PAGE);
  const link = (over: Record<string, string>) => {
    const qs = new URLSearchParams(
      Object.entries({ type, q, group, tag, state, order: byName ? 'name' : '', ...over }).filter(
        ([, v]) => v,
      ),
    ).toString();
    return `/checks${qs ? `?${qs}` : ''}`;
  };
  const pageLink = (n: number) => link({ page: n > 1 ? String(n) : '' });
  const LABEL: Record<BoardStateName, string> = {
    failing: 'Failing',
    partial: 'Failing in some places',
    none: 'No runs yet',
    passing: 'Passing',
    maintenance: 'In maintenance',
    paused: 'Paused',
  };
  const DOT: Record<BoardStateName, 'ok' | 'bad' | 'warn' | 'off'> = {
    failing: 'bad',
    partial: 'warn',
    none: 'off',
    passing: 'ok',
    maintenance: 'off',
    paused: 'off',
  };
  const boardBar = rows.length
    ? html`<nav class="stateboard" aria-label="Checks by state">${(
        ['failing', 'partial', 'passing', 'none', 'maintenance', 'paused'] as BoardStateName[]
      )
        .filter((k) => counts[k] || k === 'failing' || k === 'passing')
        .map(
          (k) =>
            html`<a class="bstate ${k}${state === k ? ' on' : ''}${counts[k] ? '' : ' zero'}" href="${link({ state: state === k ? '' : k, page: '' })}" ${state === k ? raw('aria-current="true"') : ''}>${dot(DOT[k])}<b>${counts[k]}</b> ${LABEL[k]}</a>`,
        )}
      <span class="border">${byName ? html`<a href="${link({ order: '' })}">Problems first</a> · <b>A–Z</b>` : html`<b>Problems first</b> · <a href="${link({ order: 'name' })}">A–Z</a>`}</span></nav>`
    : '';
  // How long a check has been failing, and where; for a status board that is the first thing to read.
  const failingLine = (b: BoardState | undefined) => {
    if (!b || !b.failing) return '';
    const secs = b.since ? (Date.now() - new Date(b.since).getTime()) / 1000 : null;
    const forHow = secs === null ? '' : ` for ${ago(secs).replace(' ago', '')}`;
    const where = b.where.length
      ? ` (${b.where.join(', ')}${b.failing > b.where.length ? ` and ${b.failing - b.where.length} more` : ''})`
      : '';
    return html`<span class="bfail">${b.failing === b.places ? 'Failing' : `Failing in ${b.failing} of ${b.places} places`}${forHow}${where}</span>`;
  };
  // When it runs next: a countdown that the page's script keeps current, or that a run is going now.
  const nextCell = (c: CheckListRow) => {
    const b = board.get(c.id);
    if (!c.enabled) return html`<div class="num next mut">–<small>paused</small></div>`;
    if (b?.running)
      return html`<div class="num next"><a class="brun" href="/checks/${c.id}/live?jobs=${b.running_jobs.join(',')}" title="Watch this run">Running</a><small>${b.running > 1 ? `${b.running} places` : 'now'}</small></div>`;
    if (!b?.next_due) return html`<div class="num next mut">–<small>next run</small></div>`;
    return html`<div class="num next"><time data-due="${b.next_due}" datetime="${b.next_due}">soon</time><small>next run</small></div>`;
  };
  // one option of a filter list; choosing it opens /checks with that query
  const pick = (qs: string, on: boolean, label: string) =>
    html`<option value="${qs}" ${on ? raw('selected') : ''}>${label}</option>`;
  return layout(
    'Checks',
    u,
    '/checks',
    html`
    ${head('Checks', `${rows.length} configured, ${rows.filter((c) => !c.enabled).length} paused`, newCheckBtn(u))}
    ${
      o.sample === 'load'
        ? html`<div class="card sample" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap"><div style="flex:1;min-width:260px"><b>Look around before connecting anything</b><p class="mut" style="margin:4px 0 0">Load three days of sample data: four sites, a dozen checks, people's laptops, a deploy that broke an API, a route that went through the wrong network and a BGP origin change, each explained on the Incidents page. Everything is labelled “(demo)” and comes out again with one button.</p></div><form method="post" action="/sample-data" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='Loading… (about 15 seconds)'"><button class="btn primary" type="submit">Load sample data</button></form></div>`
        : o.sample === 'remove'
          ? html`<div class="card sample" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap"><div style="flex:1;min-width:260px"><b>Sample data is loaded</b><p class="mut" style="margin:4px 0 0">The checks named “(demo)”, the demo- agents and laptops and the Partner Portal team are sample data. <a href="/insights?hours=72">See why its incidents happened</a>.</p></div><form method="post" action="/sample-data/remove" onsubmit="return confirm('Remove all sample data? Your own checks and agents are not touched.')"><button class="btn" type="submit">Remove sample data</button></form></div>`
          : ''
    }
    <div class="toolbar listfilters">
      <select aria-label="Type" data-nav>${pick('', type === '', 'All types')}${types.filter((t) => t === type || rows.some((c) => c.type === t)).map((t) => pick(`?type=${t}`, type === t, typeLabel(t)))}</select>
      ${groups.length ? html`<select aria-label="Group" data-nav>${pick(type ? `?type=${type}` : '', !group, 'All groups')}${groups.map((g) => pick(`?group=${encodeURIComponent(g)}`, group === g, g))}</select>` : ''}
      ${tags.length ? html`<select aria-label="Tag" data-nav>${pick('', !tag, 'All tags')}${tags.map((t) => pick(`?tag=${encodeURIComponent(t)}`, tag === t, t))}</select>` : ''}
      ${
        group && can(u, 'checks.edit')
          ? html`<form class="inline" method="post" action="/groups/action"><input type="hidden" name="group" value="${group}">
        <button class="sm" name="do" value="run">${icon('play', 13)}Run group</button> <button class="sm" name="do" value="pause">Pause group</button> <button class="sm" name="do" value="resume">Resume group</button></form>`
          : ''
      }
      <form method="get" class="inline" style="margin-left:auto">${type ? html`<input type="hidden" name="type" value="${type}">` : ''}<input type="text" name="q" value="${q}" placeholder="Search name or target" style="width:240px" aria-label="Search checks"></form></div>
    <script>document.querySelectorAll('select[data-nav]').forEach(function(s){s.addEventListener('change',function(){location.href='/checks'+s.value})})</script>
    ${boardBar}
    ${o.ok ? html`<div class="note">${o.ok}</div>` : ''}${o.err ? html`<div class="err">${o.err}</div>` : ''}
    ${
      can(u, 'checks.edit') && shown.length
        ? html`<form id="bulk" method="post" action="/checks/bulk" class="bulkbar" hidden>
      <b class="mono"><span id="bulkn">0</span> selected</b>
      <select name="do" aria-label="Action for the selected checks"><option value="pause">Pause</option><option value="resume">Resume</option><option value="run">Run now</option><option value="tag_add">Add tags…</option><option value="tag_remove">Remove tags…</option><option value="group">Set group…</option><option value="environment">Set environment…</option><option value="delete">Delete</option></select>
      <input type="text" name="value" placeholder="tags, group or leave empty" aria-label="Value for the action" style="width:200px">
      <select name="value" id="bulkenv" aria-label="Environment" hidden disabled><option value="">Default values</option>${(o.envs ?? []).map((e) => html`<option value="${e.id}">${e.name}</option>`)}</select>
      <button class="pri">Apply</button></form>
      <script>(function(){var f=document.getElementById('bulk'),n=document.getElementById('bulkn'),all=document.getElementById('bulkall'),act=f.elements['do'],txt=f.querySelector('input[name=value]'),env=document.getElementById('bulkenv');
      function boxes(){return document.querySelectorAll('input[name=ids][form=bulk]')}
      function upd(){var c=0;boxes().forEach(function(b){if(b.checked)c++});n.textContent=c;f.hidden=!c;if(all){all.checked=c&&c===boxes().length;all.indeterminate=c>0&&c<boxes().length}}
      function mode(){var e=act.value==='environment';env.hidden=!e;env.disabled=!e;txt.hidden=e||act.value==='pause'||act.value==='resume'||act.value==='run'||act.value==='delete';txt.disabled=txt.hidden}
      document.addEventListener('change',function(e){if(e.target.name==='ids')upd();if(e.target===all){boxes().forEach(function(b){b.checked=all.checked});upd()}if(e.target===act)mode()});
      f.addEventListener('submit',function(e){if(act.value!=='delete'||f.dataset.ok)return;e.preventDefault();var k=n.textContent;window.vantageprobeConfirm({title:'Delete '+k+(k==='1'?' check?':' checks?'),message:'Their jobs stop and their history is deleted too.',ok:'Delete'},function(){f.dataset.ok='1';f.requestSubmit()})});mode();upd()})()</script>`
        : ''
    }
    <div class="card flush">${
      listed.length
        ? html`${can(u, 'checks.edit') ? html`<label class="selall"><input type="checkbox" id="bulkall" aria-label="Select all checks"> Select all</label>` : ''}<div class="list board-list" data-now="${new Date().toISOString()}">${visible.map(
            (c) => {
              const h = hist[c.id] ?? [];
              const last = h[h.length - 1];
              const bs = stateOf(c.id);
              return html`<div class="item" data-state="${bs}">
        <div class="name">${can(u, 'checks.edit') ? html`<input type="checkbox" name="ids" value="${c.id}" form="bulk" aria-label="Select ${c.name}">` : ''}<span title="${sentenceCase(LABEL[bs])}" class="bdot">${dot(DOT[bs])}</span><div style="min-width:0"><b><a href="/checks/${c.id}">${c.name}</a><span class="chip">${typeLabel(c.type)}</span>${c.group_name ? html`<span class="chip">${c.group_name}</span>` : ''}${c.environment_name ? html`<span class="chip env">${c.environment_name}</span>` : ''}${Number(c.fallbacks) > 0 ? html`<a class="chip warn" href="/checks/${c.id}" title="The last run found ${c.fallbacks} target${Number(c.fallbacks) === 1 ? '' : 's'} through a fallback locator. The primary one needs fixing.">fallback locator</a>` : ''}${(c.tags ?? []).map((t: string) => tagChip(t))}${flakyChip(c)}${c.in_maintenance ? html`<span class="badge warn">Maintenance</span>` : ''}${c.enabled ? '' : html`<span class="badge muted">Paused</span>`}</b><small>${c.target}</small>${failingLine(board.get(c.id))}</div></div>
        <div>${o.hist24 ? ribbon24(o.hist24[c.id] ?? emptyDay()) : ribbon(h)}</div>
        ${nextCell(c)}
        <div class="num">${last ? fmtMs(last.duration_ms) : '–'}<small>last run</small></div>
        <div class="num">${pctTxt(c.success_pct)}<small>24 h</small></div>
        <div class="acts">${can(u, 'checks.run') ? html`<form class="inline" method="post" action="/checks/${c.id}/run-now"><button class="btn ibtn" title="Run now on every assigned agent" aria-label="Run ${c.name} now">${icon('play', 14)}</button></form>` : ''}${
          can(u, 'checks.edit')
            ? html`
          <form class="inline" method="post" action="/checks/${c.id}/toggle"><button class="btn ibtn" title="${c.enabled ? 'Pause' : 'Resume'}" aria-label="${c.enabled ? 'Pause' : 'Resume'} ${c.name}">${icon(c.enabled ? 'pause' : 'play', 14)}</button></form>`
            : ''
        }</div></div>`;
            },
          )}</div>${pages > 1 ? html`<nav class="pager" aria-label="Pages"><span class="mut">${(pageNo - 1) * PAGE + 1}–${Math.min(pageNo * PAGE, listed.length)} of ${listed.length}</span>${pageNo > 1 ? html`<a class="btn sm" href="${pageLink(pageNo - 1)}" rel="prev">Previous</a>` : ''}${pageNo < pages ? html`<a class="btn sm" href="${pageLink(pageNo + 1)}" rel="next">Next</a>` : ''}</nav>` : ''}`
        : html`<div class="empty"><b>${rows.length ? (state && shown.length ? `No checks ${LABEL[STATES[state][0]].toLowerCase()}` : 'No checks match') : 'No checks yet'}</b>${rows.length ? (state && shown.length ? html`<a href="${link({ state: '' })}">Show every check</a>` : 'Try a different type or search.') : can(u, 'checks.edit') ? 'Add your first check to start measuring.' : 'An admin can add checks.'}${!rows.length && u.perms?.has('*') ? html`<form method="post" action="/self-monitoring"><button class="btn" type="submit">Monitor VantageProbe itself</button></form>` : ''}</div>`
    }</div>`,
  );
}

const sentenceCase = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** A site the check can be assigned to as a whole: how many agents it has, how many are online, and how the check uses it. */
export interface SiteChoice {
  site: string;
  agents: number;
  online: number;
  mode: 'all' | 'one' | null;
  /** The first few agents of the group, by name. */
  members?: string[];
}

/** An agent the check can be assigned to by name. */
export type AgentChoice = Pick<AgentRow, 'id' | 'name' | 'site' | 'browser'>;

/** One short paragraph about the chosen kind of check; the form's script shows the one for the type picked. */
const typeAbout = (selected: string) =>
  html`<div class="typehelp" aria-live="polite">${TYPES.map((t) => html`<p data-for="${t}" ${t === selected ? '' : raw('hidden')}>${TYPE_ABOUT[t] ?? ''}</p>`)}</div>`;

export function checkFormPage(
  u: User,
  d: {
    sites?: SiteChoice[];
    groups?: string[];
    check?: CheckRow;
    agents: AgentChoice[];
    assigned: string[];
    error?: string;
    values?: Input;
    environments?: Pick<EnvironmentRow, 'id' | 'name'>[];
    varNames?: string[];
    secretNames?: string[];
    proxyNames?: string[];
    specs?: string[];
    teamBrowser?: BrowserSettings;
  },
) {
  const c = d.check;
  const v = d.values ?? {};
  const val = (k: string, fallback: any = '') =>
    String(v[k] ?? (c as Input | undefined)?.[k] ?? fallback);
  const type = v.type ?? c?.type ?? 'http';
  const interval = Number(v.interval_seconds ?? c?.interval_seconds ?? 60);
  const allAgents = v.all_agents !== undefined ? v.all_agents === 'on' : c ? c.all_agents : true;
  // what the folded block holds, so it can be left shut and still say what is set
  const timeout = Number(v.timeout_seconds ?? c?.timeout_seconds ?? 60);
  const group = String(v.group_name ?? c?.group_name ?? '');
  const tags = String(v.tags ?? (c?.tags ?? []).join(', ')).trim();
  const moreSummary = [
    `timeout ${timeout} s`,
    group ? `group ${group}` : '',
    tags ? `tags ${tags}` : '',
    c?.slug ? `slug ${c.slug}` : '',
    c?.environment_id ? 'environment set' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const DEVICES = [
    'Desktop',
    'Desktop Chrome HiDPI',
    'Desktop Edge',
    'iPhone SE',
    'iPhone 13',
    'iPhone 14',
    'Pixel 5',
    'Pixel 7',
    'Galaxy S9+',
    'Moto G4',
    'iPad (gen 7)',
    'iPad Pro 11',
    'Galaxy Tab S4',
  ];
  const devOn = new Set<string>(
    v.cfg_devices
      ? String(v.cfg_devices).split(',')
      : (c?.config?.devices ?? (c?.config?.device ? [c.config.device] : [])),
  );
  const keepOn = [
    c?.config?.capture_headers ? 'headers' : '',
    c?.config?.visual ? 'visual baseline' : '',
  ].filter(Boolean);
  const retries = Number(cfgv(c, 'retries', '0'));
  const degraded = cfgv(c, 'degraded_ms');
  // open on its own when a form comes back with an error in something inside it
  const hasMore = !!d.error && /slug|timeout|group|tag|environment/i.test(d.error);
  return layout(
    c ? 'Edit check' : 'New check',
    u,
    '/checks',
    html`
    <h1>${c ? `Edit ${c.name}` : 'New check'}</h1>
    ${d.error ? html`<div class="err">${d.error}</div>` : ''}
    <form method="post" action="${c ? `/checks/${c.id}` : '/checks'}" class="card checkform">
      <div class="row"><div><label>Name</label><input type="text" name="name" required value="${val('name')}"></div>
      <div><label>Type</label><select name="type">${TYPES.map((t) => html`<option value="${t}" ${t === type ? raw('selected') : ''}>${typeLabel(t)}</option>`)}</select></div></div>
      ${typeAbout(String(type))}
      <div class="row"><div data-not="heartbeat a2a"><label>Target</label>
        <input type="text" name="target" required value="${val('target')}">
        <div class="hint">${TYPES.map((t) => html`<span data-for="${t}" ${t === type ? '' : raw('hidden')}>${TYPE_HELP[t]}</span>`)}</div></div></div>
      <div class="row" data-for="browser"><div>
        <label for="cfg_spec">Which test to run</label>
          ${
            (d.specs ?? []).length
              ? html`<select class="spec-pick" aria-label="Choose one of your tests">${(d.specs ?? []).map((x) => html`<option value="${x}" ${x === cfgv(c, 'spec') ? raw('selected') : ''}>${x}</option>`)}<option value="" ${cfgv(c, 'spec') && !(d.specs ?? []).includes(String(cfgv(c, 'spec'))) ? raw('selected') : ''}>Another file…</option></select>`
              : ''
          }
          <input type="text" id="cfg_spec" name="cfg_spec" class="spec-input" autocomplete="off" placeholder="checkout.spec.ts" value="${cfgv(c, 'spec')}">
          <div class="hint">${(d.specs ?? []).length ? html`${(d.specs ?? []).length} test${(d.specs ?? []).length === 1 ? '' : 's'} in your repository.` : 'You have no tests yet.'} <a href="/tests/builder">Build one step by step</a> or <a href="/tests">write one</a>.</div>
      </div></div>
      <h2 class="fsec">When and where it runs</h2>
      <div class="row"><div><label>Run every</label><select name="interval_seconds">
        ${[...new Set([...INTERVALS, interval])].sort((a, b) => a - b).map((s) => html`<option value="${s}" ${s === interval ? raw('selected') : ''}>${everyLabel(s)}</option>`)}</select></div>
      <div></div></div>



      <div data-not="heartbeat"><label>Where</label>
      <p class="hint" style="margin:0 0 8px">Agents that share a location name are a group, whether that is a city or a cluster you name yourself. For a group choose <b>one agent per run</b> to have a single agent do each run, taking turns, instead of all of them.</p>
      <label style="font-weight:400"><input type="radio" name="scope" value="all" ${allAgents ? raw('checked') : ''}> <b>Every agent</b>, including future ones</label>
      <label style="font-weight:400"><input type="radio" name="scope" value="pick" ${allAgents ? '' : raw('checked')}> <b>Only the locations, clusters and agents I choose</b></label>
      <div id="pick" class="card" style="margin:8px 0 0;padding:0">
        ${
          (d.sites ?? []).length > 8
            ? html`<div class="pickbar"><input type="search" id="sitefilter" placeholder="Filter ${(d.sites ?? []).length} locations and clusters" aria-label="Filter locations and clusters" autocomplete="off">
          <select id="sitebulk" aria-label="Set every site shown"><option value="">Set every site shown to…</option><option value="">Not used</option><option value="one">One agent per run</option><option value="all">Every agent in the group</option></select><button type="button" class="sm" id="sitebulkgo">Apply</button></div>
          <script>(function(){var f=document.getElementById('sitefilter'),rows=[].slice.call(document.querySelectorAll('#pick .rule[data-site]'));function show(){var t=f.value.trim().toLowerCase();rows.forEach(function(r){r.hidden=!!t&&r.getAttribute('data-site').toLowerCase().indexOf(t)<0})}f.addEventListener('input',show);
          document.getElementById('sitebulkgo').addEventListener('click',function(){var v=document.getElementById('sitebulk').value;rows.forEach(function(r){if(!r.hidden)r.querySelector('select').value=v})});f.addEventListener('keydown',function(e){if(e.key==='Enter')e.preventDefault()})})();</script>`
            : ''
        }
        <div class="sitelist">${
          (d.sites ?? []).length
            ? (d.sites ?? []).map((st) => {
                const cur = v[`site_mode__${st.site}`] ?? st.mode ?? '';
                return html`<div class="rule" data-site="${st.site}"><div class="grow"><b>${st.site}</b><div class="cond">${st.online} of ${st.agents} agent${st.agents === 1 ? '' : 's'} online${st.members?.length ? html` · <span class="mono">${st.members.join(', ')}${st.agents > st.members.length ? ` and ${st.agents - st.members.length} more` : ''}</span>` : ''}</div></div>
          <select name="site_mode__${st.site}" style="width:auto"><option value="">Not used</option><option value="one" ${cur === 'one' ? raw('selected') : ''}>One agent per run (they take turns; another takes over if it is down)</option><option value="all" ${cur === 'all' ? raw('selected') : ''}>Every agent in the group</option></select></div>`;
              })
            : html`<div class="empty"><b>No locations or clusters yet</b>Give agents the same location name and they form a group that appears here.</div>`
        }</div>
        <details style="padding:10px 16px"><summary class="mut" style="cursor:pointer">Or pick specific agents</summary>
          ${d.agents.map((a) => html`<label style="font-weight:400;margin:4px 0"><input type="checkbox" name="agent_ids" value="${a.id}" ${d.assigned.includes(a.id) ? raw('checked') : ''}> ${a.name} <span class="mut">${a.site}${a.browser ? ' · browser' : ''}</span></label>`)}</details>
      </div>
      <script>(function(){var r=document.querySelectorAll('input[name=scope]'),p=document.getElementById('pick');function s(){var v=document.querySelector('input[name=scope]:checked').value;p.hidden=v==='all';p.inert=v==='all';p.querySelectorAll('select,input').forEach(function(e){e.disabled=v==='all';});}r.forEach(function(e){e.addEventListener('change',s);});s();})();</script>

      </div>
      <h2 class="fsec" id="howsec">How it checks</h2>
      <div class="opts">
        <div data-for="http"><div class="row"><div><label>Method</label><select name="cfg_method">${['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((m) => html`<option ${cfgv(c, 'method', 'GET').toUpperCase() === m ? raw('selected') : ''}>${m}</option>`)}</select></div>
          <div><label>Expected status <small>(blank = any below 400)</small></label><input type="text" name="cfg_expect_status" value="${cfgv(c, 'expect_status')}" placeholder="200, or 200-299, 301" inputmode="numeric"></div></div>
          ${httpRequestOptions(c)}
          ${httpPassOptions(c, v)}</div>
        <div data-for="tcp ssl websocket"><input type="hidden" name="cfg_network_path_set" value="1">
          <label class="optrow"><input type="checkbox" name="cfg_network_path" ${c?.config?.network_path === false ? '' : raw('checked')}> <span><b>Show the network path</b><span class="hint">The route from the agent to the site, with loss and latency at each hop, so a slow page can be told from a slow route. Measured automatically; a proxy in use is found on its own.</span></span></label>
          <label class="optrow"><input type="checkbox" name="cfg_capture_on_failure" value="on" ${c?.config?.capture_on_failure ? raw('checked') : ''}> <span><b>Keep the packets when it fails</b><span class="hint">Saves the headers (never the content) of the packets to and from the site as a capture file with the failed run, and says what they show: unanswered, refused, reset, or lost. Needs a Linux agent with the NET_RAW capability.</span></span></label>
        
        </div>
        <div data-for="http api browser"><details class="adv" ${c?.config?.traceparent || c?.config?.proxy || c?.config?.insecure_tls ? raw('open') : ''}><summary><b>Network</b> <span class="mut">${c?.config?.network_path === false ? 'path hidden' : 'path shown'}${c?.config?.proxy ? ' · own proxy' : ''}${c?.config?.insecure_tls ? ' · certificate not checked' : ''}</span></summary>
          <input type="hidden" name="cfg_network_path_set" value="1">
          <label class="optrow"><input type="checkbox" name="cfg_network_path" ${c?.config?.network_path === false ? '' : raw('checked')}> <span><b>Show the network path</b><span class="hint">The route from the agent to the site, with loss and latency at each hop, so a slow page can be told from a slow route. Measured automatically; a proxy in use is found on its own.</span></span></label>
          <label class="optrow"><input type="checkbox" name="cfg_capture_on_failure" value="on" ${c?.config?.capture_on_failure ? raw('checked') : ''}> <span><b>Keep the packets when it fails</b><span class="hint">Saves the headers (never the content) of the packets to and from the site as a capture file with the failed run, and says what they show: unanswered, refused, reset, or lost. Needs a Linux agent with the NET_RAW capability.</span></span></label>
        
          <div class="hint">A proxy in use is found and measured automatically.<span data-for="http api"> Set one below only to give this check its own.</span></div>
          <label><input type="checkbox" name="cfg_traceparent" ${c?.config?.traceparent ? raw('checked') : ''}> Send a <span class="mono">traceparent</span> header <small>(W3C trace context: services that support it join the same trace, and the run shows its trace id)</small></label>
          <div data-for="http api"><label>Proxy <small>(blank = the proxy in the team's <a href="/tests/defaults">browser defaults</a>, else the agent's own proxy settings; <span class="mono">direct</span> = none; <span class="mono">@name</span> = a proxy saved under <a href="/variables/connections">Connections</a>; or a URL such as <span class="mono">http://proxy.corp:3128</span>, which may contain <span class="mono">{{secret.NAME}}</span> for the password)</small></label><input type="text" name="cfg_proxy" list="proxychoices" value="${cfgv(c, 'proxy')}" placeholder="blank, direct, or http://user:{{secret.PROXY_PASSWORD}}@proxy.corp:3128"></div>
          <div data-for="browser" class="hint">The proxy, or the PAC file, for a browser check is set once, under <b>Browser settings → Network</b> below (or for every browser test under <a href="/tests/defaults">Browser defaults</a>). Say <span class="mono">direct</span> there to skip the agent’s own proxy.</div>
          <label><input type="checkbox" name="cfg_insecure_tls" value="on" ${c?.config?.insecure_tls ? raw('checked') : ''}> Do not require a trusted certificate <small>(self-signed internal certificates; better, add your CA to the agent's EXTRA_CA_CERTS)</small></label></details></div>
        <div data-for="http api">${signInOptions(c)}${connectionOptions(c)}</div>
        <div data-for="smtp"><div class="row"><div><label><input type="checkbox" name="cfg_starttls" ${c?.config?.starttls ? raw('checked') : ''}> Require STARTTLS <small>(port 587)</small></label>
          <label><input type="checkbox" name="cfg_implicit_tls" ${c?.config?.implicit_tls ? raw('checked') : ''}> TLS from the start <small>(port 465)</small></label>
          <label><input type="checkbox" name="cfg_verify" value="false" ${c?.config?.verify === false ? raw('checked') : ''}> Do not require a trusted certificate</label></div>
          <div><label>Alert when the certificate has fewer days left</label><input type="number" name="cfg_warn_days" min="1" max="365" value="${cfgv(c, 'warn_days', '14')}"></div></div>
          <div class="row"><div><label>Username <small>(optional)</small></label><input type="text" name="cfg_username" value="${cfgv(c, 'username')}" autocomplete="off"></div>
          <div><label>Password <small>(use <span class="mono">{{secret.NAME}}</span>)</small></label><input type="text" name="cfg_password" value="${cfgv(c, 'password')}" autocomplete="off" placeholder="{{secret.SMTP_PASSWORD}}"></div></div>
          <div class="row"><div><label>Check this recipient <small>(never sends a message)</small></label><input type="text" name="cfg_rcpt_to" value="${cfgv(c, 'rcpt_to')}" placeholder="postmaster@example.com"></div>
          <div><label>It should be</label><select name="cfg_expect_rcpt"><option value="accept">Accepted</option><option value="reject" ${c?.config?.expect_rcpt === 'reject' ? raw('selected') : ''}>Rejected (a relay test)</option></select></div></div>
          <label>Sender used for the test <small>(optional)</small></label><input type="text" name="cfg_mail_from" value="${cfgv(c, 'mail_from')}" placeholder="monitor@example.com"></div>
        <div data-for="ftp"><div class="row"><div><label>Security</label><select name="cfg_tls"><option value="none">None</option><option value="explicit" ${c?.config?.tls === 'explicit' ? raw('selected') : ''}>FTPS, explicit (AUTH TLS)</option><option value="implicit" ${c?.config?.tls === 'implicit' ? raw('selected') : ''}>FTPS, implicit (port 990)</option></select></div>
          <div><label><input type="checkbox" name="cfg_verify" value="false" ${c?.config?.verify === false ? raw('checked') : ''}> Do not require a trusted certificate</label></div></div>
          <div class="row"><div><label>Username</label><input type="text" name="cfg_username" value="${cfgv(c, 'username', 'anonymous')}" autocomplete="off"></div>
          <div><label>Password <small>(use <span class="mono">{{secret.NAME}}</span>)</small></label><input type="text" name="cfg_password" value="${cfgv(c, 'password')}" autocomplete="off"></div></div>
          <div class="row"><div><label>Folder or file <small>(optional)</small></label><input type="text" name="cfg_path" value="${cfgv(c, 'path')}" placeholder="/pub"></div>
          <div><label>Expect at least this many bytes</label><input type="number" name="cfg_min_bytes" min="1" value="${cfgv(c, 'min_bytes')}"></div></div>
          <label><input type="checkbox" name="cfg_download" ${c?.config?.download ? raw('checked') : ''}> Download the file instead of listing the folder</label></div>
        <div data-for="ssh"><p class="mut">With no username this only proves the server is up and speaks SSH, and records its banner and host key.</p>
          <div class="row"><div><label>Username <small>(optional)</small></label><input type="text" name="cfg_username" value="${cfgv(c, 'username')}" autocomplete="off"></div>
          <div><label>Password <small>(use <span class="mono">{{secret.NAME}}</span>)</small></label><input type="text" name="cfg_password" value="${cfgv(c, 'password')}" autocomplete="off"></div></div>
          <label>Private key <small>(instead of a password; use <span class="mono">{{secret.NAME}}</span> holding the PEM)</small></label><input type="text" name="cfg_private_key" value="${cfgv(c, 'private_key')}" autocomplete="off">
          <div class="row"><div><label>Command <small>(optional)</small></label><input type="text" name="cfg_command" value="${cfgv(c, 'command')}" placeholder="systemctl is-active nginx"></div>
          <div><label>Output must contain</label><input type="text" name="cfg_expect_output" value="${cfgv(c, 'expect_output')}" placeholder="active"></div></div>
          <div class="row"><div><label>Expected exit status</label><input type="number" name="cfg_expect_exit" min="0" max="255" value="${cfgv(c, 'expect_exit', '0')}"></div>
          <div><label>Banner must contain <small>(optional)</small></label><input type="text" name="cfg_banner_contains" value="${cfgv(c, 'banner_contains')}" placeholder="OpenSSH_9"></div></div>
          <label>Pin the host key <small>(optional; the check fails if it changes)</small></label><input type="text" name="cfg_host_key_sha256" value="${cfgv(c, 'host_key_sha256')}" placeholder="SHA256:…"></div>
        <div data-for="ntp"><div class="row"><div><label>Largest clock offset (ms)</label><input type="number" name="cfg_max_offset_ms" min="1" value="${cfgv(c, 'max_offset_ms', '100')}"></div>
          <div><label>Largest round trip (ms) <small>(optional)</small></label><input type="number" name="cfg_max_delay_ms" min="1" value="${cfgv(c, 'max_delay_ms')}"></div>
          <div><label>Highest stratum</label><input type="number" name="cfg_max_stratum" min="1" max="15" value="${cfgv(c, 'max_stratum', '15')}"></div></div></div>
        <div data-for="udp">
          <label>Message to send</label><textarea name="cfg_payload" rows="2" class="mono" placeholder="ping">${cfgv(c, 'payload')}</textarea>
          <label><input type="checkbox" name="cfg_payload_hex" value="true" ${c?.config?.payload_hex === true ? raw('checked') : ''}> The message is hex bytes <small>(e.g. 01 00 ff)</small></label>
          <div class="row"><div><label>The answer must</label><select name="cfg_match">${[
            ['contains', 'Contain'],
            ['equals', 'Equal'],
            ['regex', 'Match the pattern'],
          ].map(
            ([v, l]) =>
              html`<option value="${v}" ${cfgv(c, 'match', 'contains') === v ? raw('selected') : ''}>${l}</option>`,
          )}</select></div>
          <div><label>Expected answer <small>(optional; any answer passes when empty)</small></label><input type="text" name="cfg_expect" value="${cfgv(c, 'expect')}" placeholder="pong"></div></div>
          <div class="row"><div><label><input type="checkbox" name="cfg_expect_hex" value="true" ${c?.config?.expect_hex === true ? raw('checked') : ''}> The expected answer is hex bytes</label></div>
          <div><label>Longest wait for the answer (ms) <small>(optional)</small></label><input type="number" name="cfg_max_rtt_ms" min="1" value="${cfgv(c, 'max_rtt_ms')}"></div></div></div>
        <div data-for="heartbeat"><p class="mut">“Run every” above is how often your job should call. The check fails when no call arrives within that time plus the grace period. The address to call is shown on the check's page once it is saved.</p>
          <div class="row"><div><label>Grace period <small>(seconds a late call is still accepted)</small></label><input type="number" name="cfg_grace_seconds" min="0" max="86400" value="${cfgv(c, 'grace_seconds', '60')}"></div><div></div></div></div>
        <div data-for="websocket"><div class="row"><div><label>Send this message <small>(optional)</small></label><input type="text" name="cfg_send" value="${cfgv(c, 'send')}" placeholder='{"type":"ping"}'></div>
          <div><label>A message must contain <small>(optional)</small></label><input type="text" name="cfg_expect" value="${cfgv(c, 'expect')}" placeholder="pong"></div></div>
          <div class="row"><div><label>Subprotocol <small>(optional)</small></label><input type="text" name="cfg_subprotocol" value="${cfgv(c, 'subprotocol')}"></div>
          <div><label><input type="checkbox" name="cfg_verify" value="false" ${c?.config?.verify === false ? raw('checked') : ''}> Do not require a trusted certificate</label></div></div></div>
        <div data-for="grpc"><div class="row"><div><label>Service <small>(optional; empty asks about the server as a whole)</small></label><input type="text" name="cfg_service" value="${cfgv(c, 'service')}" maxlength="200" placeholder="payments.Payments"></div>
          <div><label>Expected status</label><select name="cfg_expect_status">${['SERVING', 'NOT_SERVING', 'UNKNOWN', 'SERVICE_UNKNOWN'].map((v) => html`<option value="${v}" ${cfgv(c, 'expect_status', 'SERVING') === v ? raw('selected') : ''}>${v}</option>`)}</select></div></div>
          <div class="row"><div><label><input type="checkbox" name="cfg_tls" value="false" ${c?.config?.tls === false ? raw('checked') : ''}> The server does not use TLS (plain HTTP/2)</label></div>
          <div><label><input type="checkbox" name="cfg_verify" value="false" ${c?.config?.verify === false ? raw('checked') : ''}> Do not require a trusted certificate</label></div></div></div>
        <div data-for="domain"><p class="mut">Reads the registration over RDAP (the registries' public service) from the agent, and fails when the domain expires within the warning period, has expired, or is being deleted.</p>
          <div class="row"><div><label>Warn this many days before it expires</label><input type="number" name="cfg_warn_days" min="0" max="3650" value="${cfgv(c, 'warn_days', '30')}"></div>
          <div><label>RDAP server <small>(optional; found automatically for public domains)</small></label><input type="text" name="cfg_rdap_server" value="${cfgv(c, 'rdap_server')}" placeholder="https://rdap.example.net"></div></div></div>
        <div data-for="postgres mysql redis mongodb"><b>Connection</b>
          <div data-for="postgres mysql redis"><div class="row"><div><label>Username <small>(use <span class="mono">{{secret.NAME}}</span> if it is private)</small></label><input type="text" name="cfg_username" value="${cfgv(c, 'username')}" autocomplete="off"></div>
            <div><label>Password <small>(use <span class="mono">{{secret.NAME}}</span>)</small></label><input type="text" name="cfg_password" value="${cfgv(c, 'password')}" autocomplete="off"></div></div></div>
          <div class="row"><div><label>Encryption</label><select name="cfg_tls"><option value="">Off</option><option value="require" ${c?.config?.tls === 'require' ? raw('selected') : ''}>On, without checking the certificate</option><option value="verify" ${c?.config?.tls === 'verify' ? raw('selected') : ''}>On, and verify the certificate</option></select></div><div></div></div></div>
        <div data-for="postgres mysql"><b>Query</b><div class="row"><div><label>Database</label><input type="text" name="cfg_database" value="${cfgv(c, 'database')}"></div>
          <div><label>Answer must contain <small>(optional)</small></label><input type="text" name="cfg_expect" value="${cfgv(c, 'expect')}"></div></div>
          <label>Query <small>(blank = SELECT 1; the first column of the first row is the answer)</small></label><textarea name="cfg_query" rows="3" style="width:100%;font:12.5px ui-monospace,Menlo,monospace" placeholder="SELECT count(*) FROM orders WHERE created_at &gt; now() - interval '15 minutes'">${cfgv(c, 'query')}</textarea></div>
        <div data-for="redis"><div class="row"><div><label>Database number</label><input type="number" name="cfg_database" min="0" max="255" value="${cfgv(c, 'database')}"></div><div></div></div>
          <div class="row"><div><label>Command <small>(optional, after PING)</small></label><input type="text" name="cfg_command" value="${cfgv(c, 'command')}" placeholder="GET health:canary"></div>
          <div><label>Answer must contain <small>(optional)</small></label><input type="text" name="cfg_expect" value="${cfgv(c, 'expect')}"></div></div></div>
        <div data-for="sip"><div class="row"><div><label>Test</label><select name="cfg_method"><option value="options">OPTIONS: is the server alive</option><option value="register" ${c?.config?.method === 'register' ? raw('selected') : ''}>REGISTER: can a phone sign in</option></select></div><div><label>Transport</label><select name="cfg_transport"><option value="udp">UDP</option><option value="tcp" ${c?.config?.transport === 'tcp' ? raw('selected') : ''}>TCP</option></select></div>
          <div><label>Expect this status <small>(blank = any 2xx)</small></label><input type="number" name="cfg_expect_status" value="${cfgv(c, 'expect_status')}"></div></div>
          <label><input type="checkbox" name="cfg_any_response" ${c?.config?.any_response ? raw('checked') : ''}> Any answer counts as up <small>(OPTIONS only; a 401 or 404 still proves the server is alive)</small></label>
          <div class="row"><div><label>Username <small>(REGISTER)</small></label><input type="text" name="cfg_username" value="${cfgv(c, 'username')}" autocomplete="off"></div>
          <div><label>Password <small>(<span class="mono">{{secret.NAME}}</span> works)</small></label><input type="text" name="cfg_password" value="${cfgv(c, 'password')}" autocomplete="off"></div></div>
          <div class="row"><div><label>Domain <small>(blank = the server's address)</small></label><input type="text" name="cfg_domain" value="${cfgv(c, 'domain')}" placeholder="sip.example.com"></div>
          <div><label>Registration time (seconds)</label><input type="number" name="cfg_expires" min="10" max="3600" value="${cfgv(c, 'expires', '60')}"></div></div>
          <label><input type="checkbox" name="cfg_keep_registered" ${c?.config?.keep_registered ? raw('checked') : ''}> Leave the registration in place <small>(by default it is removed again so the monitor leaves nothing behind)</small></label></div>
        <div data-for="snmp"><div class="row"><div><label>Version</label><select name="cfg_version"><option value="2c">2c (community)</option><option value="3" ${c?.config?.version === '3' ? raw('selected') : ''}>3 (user and passwords)</option></select></div><div><label>Community <small>(version 2c; use <span class="mono">{{secret.NAME}}</span>)</small></label><input type="text" name="cfg_community" value="${cfgv(c, 'community', 'public')}" autocomplete="off"></div></div>
          <div class="row"><div><label>User <small>(version 3)</small></label><input type="text" name="cfg_user" value="${cfgv(c, 'user')}" autocomplete="off"></div>
          <div><label>Context name <small>(optional)</small></label><input type="text" name="cfg_context" value="${cfgv(c, 'context')}" autocomplete="off"></div></div>
          <div class="row"><div><label>Authentication <small>(blank = none)</small></label><select name="cfg_auth_protocol">${['md5', 'sha', 'sha224', 'sha256', 'sha384', 'sha512'].map((p) => raw(`<option value="${p}" ${(c?.config?.auth_protocol ?? 'sha') === p ? 'selected' : ''}>${p === 'sha' ? 'SHA-1' : p.toUpperCase()}</option>`))}</select></div>
          <div><label>Authentication password <small>(8+ characters; <span class="mono">{{secret.NAME}}</span> works)</small></label><input type="text" name="cfg_auth_password" value="${cfgv(c, 'auth_password')}" autocomplete="off"></div></div>
          <div class="row"><div><label>Privacy <small>(needs authentication)</small></label><select name="cfg_priv_protocol"><option value="aes">AES-128</option><option value="des" ${c?.config?.priv_protocol === 'des' ? raw('selected') : ''}>DES</option></select></div>
          <div><label>Privacy password <small>(blank = no encryption)</small></label><input type="text" name="cfg_priv_password" value="${cfgv(c, 'priv_password')}" autocomplete="off"></div></div>
          <div class="row"><div><label>Also report</label><select name="cfg_preset"><option value="">Just the OIDs below</option><option value="interfaces" ${c?.config?.preset === 'interfaces' ? raw('selected') : ''}>Interfaces: status, traffic, errors, CPU</option><option value="system" ${c?.config?.preset === 'system' ? raw('selected') : ''}>System: name, uptime, CPU</option><option value="neighbors" ${c?.config?.preset === 'neighbors' ? raw('selected') : ''}>Neighbours: what each port connects to (LLDP, CDP)</option></select></div></div>
          <div class="row"><div><label>Neighbours that must be seen <small>(names, comma separated; <span class="mono">port=name</span> to pin a port)</small></label><input type="text" name="cfg_expect_neighbors" value="${cfgv(c, 'expect_neighbors')}" placeholder="core-sw-2, Gi0/7=edge-9"></div>
          <div><label>At least this many neighbours</label><input type="number" name="cfg_min_neighbors" min="1" value="${cfgv(c, 'min_neighbors')}"></div></div>
          <label>OIDs <small>(one per line: <span class="mono">OID name min=N max=N equals=X rate</span>; <span class="mono">rate</span> turns a counter into a per-second rate)</small></label>
          <textarea name="cfg_oids" rows="4" placeholder="1.3.6.1.2.1.1.3.0 uptime min=1&#10;1.3.6.1.4.1.2021.10.1.3.1 load1 max=4">${v.cfg_oids ?? c?.config?.oids_text ?? ''}</textarea>
          <div class="row"><div><label>Interfaces that must be up <small>(names, comma separated)</small></label><input type="text" name="cfg_expect_up" value="${cfgv(c, 'expect_up')}" placeholder="eth0, Gi0/1"></div>
          <div><label>Only these interfaces <small>(blank = all)</small></label><input type="text" name="cfg_interfaces" value="${cfgv(c, 'interfaces')}"></div></div>
          <div class="row"><div><label>Fail above this utilisation (%)</label><input type="number" name="cfg_max_util_pct" min="1" max="100" value="${cfgv(c, 'max_util_pct')}"></div>
          <div><label>Fail above this error rate (per second)</label><input type="number" name="cfg_max_errors_per_s" min="1" value="${cfgv(c, 'max_errors_per_s')}"></div>
          <div><label>Fail above this CPU load (%)</label><input type="number" name="cfg_max_cpu_pct" min="1" max="100" value="${cfgv(c, 'max_cpu_pct')}"></div></div>
          <div class="row"><div><label>Fail above this packet drop rate (per second)</label><input type="number" name="cfg_max_discards_per_s" min="1" value="${cfgv(c, 'max_discards_per_s')}"></div>
          <div><label>Fail above this memory use (%)</label><input type="number" name="cfg_max_memory_pct" min="1" max="100" value="${cfgv(c, 'max_memory_pct')}"></div></div></div>
        <div data-for="a2a">
          <p class="mut">Each agent this check runs on measures the path to the other agents: round-trip time, jitter, and packet loss on the way there and on the way back. The others must run the echo responder (<span class="mono">AGENT_ECHO_LISTEN=:7070</span> on the agent) and be reachable on that port over UDP and TCP; the Mesh page lists exactly what to allow in a firewall. Keys and addresses are handled for you.</p>
          <label>Test</label><label style="font-weight:400"><input type="radio" name="cfg_peers_mode" value="all" ${c?.config?.peers_mode === 'pick' ? '' : raw('checked')}> every other agent that is listening, including future ones</label>
          <label style="font-weight:400"><input type="radio" name="cfg_peers_mode" value="pick" ${c?.config?.peers_mode === 'pick' ? raw('checked') : ''}> only the agents I pick</label>
          <div class="card" style="margin:6px 0;padding:6px 14px">${d.agents.map((a) => html`<label style="font-weight:400;margin:4px 0"><input type="checkbox" name="cfg_peer_ids" value="${a.id}" ${(Array.isArray(c?.config?.peer_ids) ? c.config.peer_ids : []).includes(a.id) ? raw('checked') : ''}> ${a.name} <span class="mut">${a.site ?? ''}</span></label>`)}</div>
          <div class="row"><div><label>Packets per path</label><input type="number" name="cfg_packets" min="10" max="500" value="${cfgv(c, 'packets', '50')}"></div>
            <div><label>Gap between packets <small>(ms)</small></label><input type="number" name="cfg_interval_ms" min="5" max="1000" value="${cfgv(c, 'interval_ms', '20')}"></div></div>
          <div class="row"><div><label>Fail above this loss <small>(%, default 5)</small></label><input type="number" name="cfg_max_loss_pct" min="0" max="100" value="${cfgv(c, 'max_loss_pct')}"></div>
            <div><label>Fail above this round trip <small>(ms, optional)</small></label><input type="number" name="cfg_max_rtt_ms" min="1" value="${cfgv(c, 'max_rtt_ms')}"></div>
            <div><label>Fail above this jitter <small>(ms, optional)</small></label><input type="number" name="cfg_max_jitter_ms" min="1" value="${cfgv(c, 'max_jitter_ms')}"></div></div>
          <label><input type="checkbox" name="cfg_throughput" ${c?.config?.throughput ? raw('checked') : ''}> Also measure throughput, up and down <small>(a few seconds of traffic per path each run; keep the interval long)</small></label>
          <label>Fail below this throughput <small>(Mbit/s, optional)</small></label><input type="number" name="cfg_min_mbps" min="1" value="${cfgv(c, 'min_mbps')}"></div>
        <div data-for="perf"><p class="mut">Measures the path to an agent that runs the echo responder (<span class="mono">AGENT_ECHO_LISTEN=:7070</span>, optionally <span class="mono">AGENT_ECHO_KEY</span>). Voice sends 50 packets a second like a phone call.</p>
          <div class="row"><div><label>Test</label><select name="cfg_mode"><option value="voice">Voice quality: loss, jitter, MOS</option><option value="latency" ${c?.config?.mode === 'latency' ? raw('selected') : ''}>Latency and loss</option><option value="bandwidth" ${c?.config?.mode === 'bandwidth' ? raw('selected') : ''}>Bandwidth (TCP up and down)</option></select></div>
          <div><label>Seconds</label><input type="number" name="cfg_seconds" min="1" max="60" value="${cfgv(c, 'seconds', '5')}"></div>
          <div><label>Responder key <small>(if it requires one; use <span class="mono">{{secret.NAME}}</span>)</small></label><input type="text" name="cfg_key" value="${cfgv(c, 'key')}" autocomplete="off"></div></div>
          <div class="row"><div><label>Fail above this loss (%)</label><input type="number" name="cfg_max_loss_pct" min="0" max="100" value="${cfgv(c, 'max_loss_pct')}"></div>
          <div><label>Fail above this jitter (ms)</label><input type="number" name="cfg_max_jitter_ms" min="1" value="${cfgv(c, 'max_jitter_ms')}"></div>
          <div><label>Fail above this late-packet discard <small>(%)</small></label><input type="number" name="cfg_max_discard_pct" min="0" max="100" value="${cfgv(c, 'max_discard_pct')}"></div>
          <div><label>Fail above this round trip (ms)</label><input type="number" name="cfg_max_rtt_ms" min="1" value="${cfgv(c, 'max_rtt_ms')}"></div>
          <div><label>Fail below this MOS <small>(1–4.5; 4.0 is good)</small></label><input type="text" name="cfg_min_mos" value="${cfgv(c, 'min_mos')}" placeholder="3.6"></div></div>
          <div class="row"><div><label>Bandwidth: fail below this upload (Mbit/s)</label><input type="number" name="cfg_min_upload_mbps" min="1" value="${cfgv(c, 'min_upload_mbps')}"></div>
          <div><label>Bandwidth: fail below this download (Mbit/s)</label><input type="number" name="cfg_min_download_mbps" min="1" value="${cfgv(c, 'min_download_mbps')}"></div></div></div>
        <div data-for="dns"><div class="row"><div><label>What to check</label><select name="cfg_mode"><option value="">A lookup</option><option value="trace" ${c?.config?.trace ? raw('selected') : ''}>A trace from the root servers (every delegation, every name server)</option><option value="dnssec" ${c?.config?.dnssec ? raw('selected') : ''}>DNSSEC (signed, validated, signatures not about to expire)</option></select></div>
          <div><label>DNSSEC: alert when signatures expire within (days)</label><input type="number" name="cfg_warn_days" min="1" max="90" value="${cfgv(c, 'warn_days', '7')}"></div></div><label ><input type="checkbox" name="cfg_verify_chain" ${c?.config?.verify_chain ? raw('checked') : ''}> DNSSEC: also validate the chain of signatures from the root (it does not rely on the resolver\u2019s own verdict)</label><label>Record type</label><input type="text" name="cfg_record_type" value="${cfgv(c, 'record_type', 'A')}">
          <label>Resolver <small>(blank = system)</small></label><input type="text" name="cfg_server" value="${cfgv(c, 'server')}">
          <div class="row"><div><label>Sent over</label><select name="cfg_transport"><option value="">UDP (TCP when the answer is cut short)</option><option value="tcp" ${c?.config?.transport === 'tcp' ? raw('selected') : ''}>TCP</option></select></div>
            <div><label>Recursion</label><select name="cfg_recursion"><option value="">Ask the resolver to look it up</option><option value="off" ${c?.config?.recursion === false ? raw('selected') : ''}>Off (ask a name server about its own zone)</option></select></div>
            <div><label>Class</label><select name="cfg_class"><option value="">IN (the internet)</option><option value="CH" ${c?.config?.class === 'CH' ? raw('selected') : ''}>CH (a server's own records, such as its version)</option></select></div></div>
          <label>Answer must contain</label><input type="text" name="cfg_expect" value="${cfgv(c, 'expect')}">
          <div class="row"><div><label>Compare resolvers <small>(comma-separated; fails if their answers differ)</small></label><input type="text" name="cfg_servers" placeholder="8.8.8.8, 1.1.1.1, 9.9.9.9" value="${cfgv(c, 'servers')}"></div><div><label>Resolvers agree when</label><select name="cfg_agreement"><option value="">Every resolver gives the same answers</option><option value="overlap" ${c?.config?.agreement === 'overlap' ? raw('selected') : ''}>They share at least one answer (a name behind a CDN or round robin)</option><option value="any" ${c?.config?.agreement === 'any' ? raw('selected') : ''}>Each one answers (only speed is compared)</option></select></div></div></div>
        <div data-for="api">${apiBuilder(String(c?.config?.steps_text ?? ''))}</div>
        <div data-for="ping"><div class="row"><div><label>Packets per run</label><input type="number" name="cfg_count" min="1" max="50" value="${cfgv(c, 'count', '5')}"></div>
          <div><label>Fail above this packet loss (%)</label><input type="number" name="cfg_loss_threshold" min="0" max="100" value="${cfgv(c, 'loss_threshold', '20')}"></div>
          <div><label>Fail above this average (ms, optional)</label><input type="number" name="cfg_max_avg_ms" min="1" value="${cfgv(c, 'max_avg_ms', '')}"></div></div></div>
        <div data-for="ssl"><label>Alert when fewer than this many days remain</label><input type="number" name="cfg_warn_days" min="1" max="365" value="${cfgv(c, 'warn_days', '14')}">
          <label><input type="checkbox" name="cfg_verify" value="false" ${c?.config?.verify === 'false' ? raw('checked') : ''}> Do not require a trusted chain <small>(self-signed internal certificates)</small></label></div>
        <div data-for="bgp"><label>Expected origin AS <small>(comma-separated; blank = any)</small></label><input type="text" name="cfg_expected_asn" placeholder="15169" value="${cfgv(c, 'expected_asn')}">
          <label>Minimum visibility % <small>(share of RIPE RIS peers that must see it)</small></label><input type="number" name="cfg_min_visibility" min="1" max="100" value="${cfgv(c, 'min_visibility')}">
          <div class="row"><div><label>Fail above this many updates <small>(announcements + withdrawals in the window)</small></label><input type="number" name="cfg_max_updates" min="1" value="${cfgv(c, 'max_updates')}"></div>
          <div><label>Window (minutes)</label><input type="number" name="cfg_window_minutes" min="5" max="1440" value="${cfgv(c, 'window_minutes', '60')}"></div></div>
          <label>Fail when more peers than this change path between runs <small>(blank = never; an agent restart starts a fresh comparison)</small></label><input type="number" name="cfg_max_path_changes" min="0" value="${cfgv(c, 'max_path_changes')}"></div>
        <div data-for="browser">
          <details class="adv" id="devs" ${devOn.size ? raw('open') : ''}><summary><b>Devices</b> <span class="mut">${devOn.size ? [...devOn].join(', ') : 'desktop'}</span></summary>
            <div class="hint">Tick a phone or tablet to run as it (viewport, user agent, touch). Tick several to run the test on each, in one result.</div>
            <div class="devgrid">${DEVICES.map((n) => html`<label class="optrow"><input type="checkbox" name="cfg_devices" value="${n}" ${devOn.has(n) ? raw('checked') : ''}> ${n}</label>`)}</div></details>
          <details class="adv" id="keep" ${keepOn.length || qualitySet(c) ? raw('open') : ''}><summary><b>What to keep and measure</b> <span class="mut">${keepOn.length ? keepOn.join(' · ') : 'failures only'} · ${qualitySummary(c)}</span></summary>
            <label class="optrow"><input type="checkbox" name="cfg_capture_headers" ${c?.config?.capture_headers ? raw('checked') : ''}> <span><b>Request and response headers</b><span class="hint">Shown in each request's details on every run. Cookies, authorization and token-like values are removed on the agent before anything is sent.</span></span></label>
            <label class="optrow"><input type="checkbox" name="cfg_visual" id="cfg_visual" ${c?.config?.visual ? raw('checked') : ''}> <span><b>Compare screenshots with a baseline</b><span class="hint">Each screenshot the test takes is compared with the one of the same name from earlier runs on the same agent. The first becomes the baseline; accept a change on the run to replace it.</span></span></label>
            <input type="hidden" name="cfg_visual_set" value="1">
            <div class="row" id="visualopts" style="gap:14px" ${c?.config?.visual ? '' : raw('hidden')}><div><label>Tolerance <small>(% of pixels that may differ)</small></label><input type="number" name="cfg_visual_tolerance" min="0" max="100" step="0.01" value="${cfgv(c, 'visual_tolerance', '0.1')}"></div>
            <div><label class="optrow"><input type="checkbox" name="cfg_visual_fail" ${c?.config?.visual_fail === false ? '' : raw('checked')}> Fail the run on a visual change</label></div></div>
            ${qualityFields(c)}</details>
          <details class="adv" id="pwsettings" ${changedCount(browserOwn(c?.config)) || cfgv(c, 'secrets') ? raw('open') : ''}><summary><b>Browser settings</b> <span class="mut">${changedCount(browserOwn(c?.config)) ? `${changedCount(browserOwn(c?.config))} changed for this check` : 'team defaults apply'}${cfgv(c, 'secrets') ? ` · extra secrets ${cfgv(c, 'secrets')}` : ''}</span></summary>
            <div class="hint">Video, trace, screenshots, time limits and language start at the team’s defaults, set once under <a href="/tests/defaults">Browser defaults</a>. Change one here only for this check.</div>
            ${browserSettingsFields(browserOwn(c?.config), { prefix: 'cfg_', team: d.teamBrowser, scope: 'check' })}
            <div class="subsec" id="limits"><h3>What applies to the chosen test, all told</h3>
              <div id="specsettings-live" class="specsettings" data-url="/checks/spec-settings"><div class="specsettings-out mut">Choose a test to see its time limits, read from the test and your repository's Playwright configuration.</div></div></div>
            <div class="subsec" id="secrets"><h3>Extra secrets</h3>
              <div class="hint">Nothing to list for a test that names its secrets: write <span class="mono">{{secret.NAME}}</span> in a step (or read <span class="mono">process.env.VANTAGEPROBE_SECRET_NAME</span> in code) and the check passes it on. List one here only when the test builds a secret’s name in code.</div>
              <label for="cfg_secrets" class="sr">Extra secrets</label><input type="text" id="cfg_secrets" name="cfg_secrets" placeholder="API_TOKEN, DB_PASS" value="${cfgv(c, 'secrets')}"></div></details>
        </div>
        <div data-for="traceroute">
          ${(() => {
            const proto = String(cfgv(c, 'protocol', c ? 'icmp' : 'tcp'));
            const opt = (v: string, label: string) =>
              html`<option value="${v}" ${proto === v ? raw('selected') : ''}>${label}</option>`;
            return html`<div class="row"><div><label>Probe protocol <small>(TCP to the real port gets through firewalls that drop pings and UDP)</small></label>
              <select name="cfg_protocol">${opt('tcp', 'TCP (default)')}${opt('icmp', 'ICMP (ping)')}${opt('udp', 'UDP')}${opt('sctp', 'SCTP')}</select></div>
              <div><label>Port <small>(blank: 443 for TCP. For UDP and SCTP use a port nothing listens on)</small></label><input type="number" name="cfg_port" min="1" max="65535" value="${cfgv(c, 'port')}"></div></div>`;
          })()}
          <div class="row"><div><label>Probes per hop</label><input type="number" name="cfg_cycles" min="3" max="100" value="${cfgv(c, 'cycles', '10')}"></div>
            <div><label>Stop at hop <small>(5 to 64; blank: 30)</small></label><input type="number" name="cfg_max_ttl" min="5" max="64" value="${cfgv(c, 'max_ttl')}"></div>
            <div><label>Flows <small>(TCP or UDP, 3 when blank; 1 follows one path. Routers that spread traffic over several links send each connection down one of them, so more flows find the others. 1 to 16)</small></label><input type="number" name="cfg_flows" min="1" max="16" placeholder="3" value="${cfgv(c, 'flows', '')}"></div></div>
          <b>Fail the run when</b>
          <div class="row"><div><label>The destination is not reached, or loses more than <small>(%)</small></label><input type="number" name="cfg_loss_threshold" min="1" max="100" value="${cfgv(c, 'loss_threshold', '20')}"></div>
            <div><label>The path is longer than <small>(hops; blank: any length)</small></label><input type="number" name="cfg_fail_hops_over" min="1" max="64" value="${cfgv(c, 'fail_hops_over')}"></div>
            <div><label>The destination answers slower than <small>(ms on average; blank: any)</small></label><input type="number" name="cfg_fail_latency_over_ms" min="1" max="60000" value="${cfgv(c, 'fail_latency_over_ms')}"></div></div>
          <input type="hidden" name="cfg_broken_set" value="1">
          <label><input type="checkbox" name="cfg_fail_on_broken_path" ${c?.config?.fail_on_broken_path === false ? '' : raw('checked')}> A path that does not reach the destination fails the run <small>(when flows find paths that do not arrive while others do, some connections fail even though the first path is fine)</small></label>
          <input type="hidden" name="cfg_rdns_set" value="1">
          <label><input type="checkbox" name="cfg_rdns" ${c?.config?.rdns === false ? '' : raw('checked')}> Look up the name of each router <small>(reverse DNS; untick to leave it out, which also keeps router addresses from being looked up by name)</small></label>
          <label><input type="checkbox" name="cfg_mtu" ${c?.config?.mtu ? raw('checked') : ''}> Measure the path MTU <small>(the largest packet that crosses the path without being split. Large packets dropped without a reply make some pages hang while small requests work. IPv4; needs ping on the agent)</small></label></div>
      </div>
      <style>[data-for][hidden],[data-not][hidden]{display:none}</style>
            <details class="adv" id="more" ${hasMore ? raw('open') : ''}><summary><b>Timeout, group and tags</b> <span class="mut">${moreSummary}</span></summary>
      <div class="row"><div><label>Slug <small>(letters, digits, dashes; blank = from name)</small></label><input type="text" name="slug" value="${val('slug')}"></div></div>
      <div class="row"><div><label>Timeout <small>(seconds, 1–600)</small></label><input type="number" name="timeout_seconds" min="1" max="600" value="${val('timeout_seconds', 60)}"></div></div>
      <datalist id="groups">${(d.groups ?? []).map((g) => html`<option value="${g}">`)}</datalist>
      <div class="row"><div><label>Group <small>(optional; groups let you run or pause related checks together)</small></label><input type="text" name="group_name" list="groups" maxlength="60" value="${val('group_name')}" placeholder="Parts site, ERP, Network"></div><div><label>Tags <small>(optional, comma separated; filter and act on checks in bulk)</small></label><input type="text" name="tags" maxlength="400" value="${v.tags ?? (c?.tags ?? []).join(', ')}" placeholder="prod, checkout"></div></div>
      ${
        (d.environments ?? []).length
          ? html`<div class="row"><div><label>Environment <small>(which column of <a href="/variables">Variables</a> this check uses)</small></label><select name="environment_id"><option value="">Default values</option>
        ${(d.environments ?? []).map((e) => html`<option value="${e.id}" ${(v.environment_id ?? c?.environment_id) === e.id ? raw('selected') : ''}>${e.name}</option>`)}</select></div><div></div></div>`
          : ''
      }
      </details>
      <details class="adv" id="rel" ${retries || degraded ? raw('open') : ''}><summary><b>Retries and slow warnings</b> <span class="mut">${retries ? `${retries} retr${retries === 1 ? 'y' : 'ies'}` : 'no retries'}${degraded ? ` · degraded above ${msText(degraded)}` : ''}</span></summary>
      <div class="row"><div><label>Retry on failure <small>(0–5 times; a check only counts as failed if every try fails)</small></label><input type="number" name="cfg_retries" min="0" max="5" value="${cfgv(c, 'retries', '0')}"></div>
        <div><label>Wait between tries <small>(seconds)</small></label><input type="number" name="cfg_retry_delay_seconds" min="0" max="120" value="${cfgv(c, 'retry_delay_seconds', '5')}"></div>
        <div><label>Mark as degraded above <small>(milliseconds; blank = off)</small></label><input type="number" name="cfg_degraded_ms" min="1" value="${cfgv(c, 'degraded_ms')}"></div></div></details>
      ${
        (d.varNames ?? []).length ||
        (d.secretNames ?? []).length ||
        can(u, 'variables.edit') ||
        can(u, 'secrets.edit')
          ? html`<div class="insert" id="insert" hidden role="dialog" aria-label="Insert a variable or secret" data-can-var="${can(u, 'variables.edit') ? '1' : ''}" data-can-secret="${can(u, 'secrets.edit') ? '1' : ''}" data-vars="${JSON.stringify(d.varNames ?? [])}" data-secrets="${JSON.stringify(d.secretNames ?? [])}">
        <div class="ins-h"><span class="ins-t">Insert</span>
          <input type="search" placeholder="Search ${(d.varNames ?? []).length + (d.secretNames ?? []).length} names, or type a new one" aria-label="Search variables and secrets" autocomplete="off">
          <span class="seg3" role="group" aria-label="Show"><button type="button" data-kind="all" aria-pressed="true">All</button><button type="button" data-kind="var" aria-pressed="false">Variables</button><button type="button" data-kind="secret" aria-pressed="false">Secrets</button></span></div>
        <div class="ins-list"></div><div class="ins-count mut" aria-live="polite"></div><div class="ins-foot mut">Type <span class="mono">{{</span> in a field to open this. Manage them in the <a href="/variables">Library</a>.</div></div>`
          : ''
      }
      ${proxyChoices(d.proxyNames)}
      <div class="formfoot">
        <label class="switch"><input type="checkbox" role="switch" name="enabled" ${(v.enabled !== undefined ? v.enabled === 'on' : c ? c.enabled : true) ? raw('checked') : ''}><span class="knob" aria-hidden="true"></span><span><b>Enabled</b> <span class="mut">runs on its schedule</span></span></label>
        <span class="grow"></span>
        ${c ? html`<button class="dng" formaction="/checks/${c.id}/delete" formnovalidate data-confirm-title="Delete this check?" data-confirm="Delete ${c.name}? Its runs stop and its alerts close. Past results stay." data-confirm-ok="Delete check">Delete check</button>` : ''}
        <a class="btn" href="${c ? `/checks/${c.id}` : '/checks'}">Cancel</a>
        <button class="pri">${c ? 'Save changes' : 'Create check'}</button>
      </div>
    </form>
    <script>(function(){var t=document.querySelector('select[name=type]');function s(){document.querySelectorAll('[data-for]').forEach(function(d){d.hidden=d.getAttribute('data-for').split(' ').indexOf(t.value)<0;d.querySelectorAll('input,select,textarea').forEach(function(e){e.disabled=d.hidden;});});document.querySelectorAll('[data-not]').forEach(function(d){var h=d.getAttribute('data-not').split(' ').indexOf(t.value)>=0;d.hidden=h;d.querySelectorAll('input,select,textarea').forEach(function(e){e.disabled=h;});});var hs=document.getElementById('howsec'),op=document.querySelector('.opts');if(hs&&op)hs.hidden=![].some.call(op.children,function(e){return !e.hidden&&e.tagName==='DIV'});}t.addEventListener('change',s);s();var hh=location.hash&&document.getElementById(location.hash.slice(1));if(hh){var dd=hh.tagName==='DETAILS'?hh:hh.closest('details');if(dd)dd.open=true;hh.scrollIntoView({block:'start'});}var vs=document.getElementById('cfg_visual'),vo=document.getElementById('visualopts');if(vs&&vo)vs.addEventListener('change',function(){vo.hidden=!vs.checked;});})();</script>
`,
  );
}

/** What an HTTP answer must hold to pass, beyond its status: one panel, with what is set in its summary. */
function httpPassOptions(c: CheckRow | undefined, v: Record<string, unknown>) {
  const assertions = String(v.cfg_assertions ?? c?.config?.assertions_text ?? '');
  const n = assertions.split('\n').filter((l) => l.trim()).length;
  const said = [
    cfgv(c, 'body_contains') ? 'body text' : '',
    n ? `${n} assertion${n === 1 ? '' : 's'}` : '',
    cfgv(c, 'cert_warn_days') ? `certificate ${cfgv(c, 'cert_warn_days')} days` : '',
    cfgv(c, 'http3') ? 'HTTP/3' : '',
  ].filter(Boolean);
  return html`<details class="adv" id="passing" ${said.length ? raw('open') : ''}><summary><b>What must hold</b> <span class="mut">${said.length ? said.join(' · ') : 'body text, assertions, certificate, HTTP/3'}</span></summary>
    <label>Body must contain</label><input type="text" name="cfg_body_contains" value="${cfgv(c, 'body_contains')}">
    <label>Assertions <small>(one per line)</small></label><textarea name="cfg_assertions" rows="5" class="codearea" placeholder="status = 200&#10;time < 800&#10;header content-type contains json&#10;json $.status = healthy">${assertions}</textarea>
    <div class="hint">status, time (ms), body, header NAME, json $.path. Operators: = != &lt; &gt; contains not_contains matches exists.</div>
    <div class="row"><div><label>Fail when the certificate has fewer days left <small>(blank = never)</small></label><input type="number" name="cfg_cert_warn_days" min="1" max="365" value="${cfgv(c, 'cert_warn_days')}"></div>
    <div><label>HTTP/3 (QUIC) <small>(https only)</small></label><select name="cfg_http3">${[
      ['', 'Off: only say whether the site offers it'],
      ['report', 'Check that it answers on UDP from the agent'],
      ['require', 'Fail when it does not answer on UDP'],
    ].map(
      ([val, label]) =>
        html`<option value="${val}" ${cfgv(c, 'http3') === val ? raw('selected') : ''}>${label}</option>`,
    )}</select></div></div></details>`;
}

/** What an HTTP check sends beyond the address: headers, a body, how it signs in, and whether it follows redirects. Folded away until one is used. */
function httpRequestOptions(c: CheckRow | undefined) {
  const cf = (c?.config ?? {}) as Record<string, unknown>;
  const headers =
    cf.headers && typeof cf.headers === 'object'
      ? Object.entries(cf.headers as Record<string, string>)
      : [];
  const bodyType = String(cf.body_type ?? 'json');
  const said = [
    headers.length ? `${headers.length} header${headers.length === 1 ? '' : 's'}` : '',
    cf.body ? `${bodyType.toUpperCase()} body` : '',
    cf.follow_redirects === false ? 'redirects not followed' : '',
  ].filter(Boolean);
  return html`<details class="adv" ${said.length ? raw('open') : ''}><summary><b>Request</b> <span class="mut">${said.length ? said.join(' · ') : 'headers, body, redirects'}</span></summary>
    <label>Headers <small>(one per line, Name: value; a credential comes from a secret: Authorization: Bearer {{secret.API_TOKEN}})</small></label>
    <textarea name="cfg_headers" rows="3" class="mono" placeholder="Accept: application/json&#10;X-Tenant: acme">${headers.map(([k, v]) => `${k}: ${v}`).join('\n')}</textarea>
    <div class="row"><div><label>Body type</label><select name="cfg_body_type">${[
      ['json', 'JSON'],
      ['form', 'Form (a=1&b=2)'],
      ['text', 'Text'],
      ['xml', 'XML'],
    ].map(
      ([v, l]) => html`<option value="${v}" ${bodyType === v ? raw('selected') : ''}>${l}</option>`,
    )}</select></div>
    <div><label>Redirects</label><select name="cfg_follow_redirects"><option value="">Follow them (up to 10)</option><option value="off" ${cf.follow_redirects === false ? raw('selected') : ''}>Do not follow: check the redirect itself</option></select></div></div>
    <label>Body <small>(POST, PUT, PATCH; may contain {{secret.NAME}} and {{var.NAME}})</small></label>
    <textarea name="cfg_body" rows="3" class="mono" placeholder='{"ping": true}'>${String(cf.body ?? '')}</textarea>
  </details>`;
}

/** How an HTTP or API check signs in (an API check: each step without an Authorization header of its own). */
function signInOptions(c: CheckRow | undefined) {
  const cf = (c?.config ?? {}) as Record<string, unknown>;
  const auth = String(cf.http_auth ?? '');
  const show = (k: string) => (auth === k ? '' : raw('hidden'));
  const said = auth
    ? ({ basic: 'basic', bearer: 'bearer token', oauth2: 'OAuth 2.0 client credentials' }[auth] ??
      '')
    : '';
  return html`<details class="adv" ${said ? raw('open') : ''}><summary><b>Sign-in</b> <span class="mut">${said || 'basic, bearer token or OAuth 2.0; for an API check, every step without its own Authorization header'}</span></summary>
    <label>How it signs in</label><select name="cfg_http_auth" data-auth-pick>${[
      ['', 'None'],
      ['basic', 'Basic (username and password)'],
      ['bearer', 'Bearer token'],
      ['oauth2', 'OAuth 2.0 client credentials (token fetched and reused)'],
    ].map(
      ([v, l]) => html`<option value="${v}" ${auth === v ? raw('selected') : ''}>${l}</option>`,
    )}</select>
    <div class="row" data-auth="basic" ${show('basic')}><div><label>Username</label><input type="text" name="cfg_http_user" value="${String(cf.http_user ?? '')}" autocomplete="off"></div>
      <div><label>Password <small>(a secret)</small></label><input type="text" name="cfg_http_password" value="${String(cf.http_password ?? '')}" placeholder="{{secret.SITE_PASSWORD}}" autocomplete="off"></div></div>
    <div data-auth="bearer" ${show('bearer')}><label>Token <small>(a secret)</small></label><input type="text" name="cfg_http_token" value="${String(cf.http_token ?? '')}" placeholder="{{secret.API_TOKEN}}" autocomplete="off"></div>
    <div data-auth="oauth2" ${show('oauth2')}><label>Token endpoint</label><input type="text" name="cfg_oauth_token_url" value="${String(cf.oauth_token_url ?? '')}" placeholder="https://login.example.com/oauth2/token">
      <div class="row"><div><label>Client id</label><input type="text" name="cfg_oauth_client_id" value="${String(cf.oauth_client_id ?? '')}" autocomplete="off"></div>
      <div><label>Client secret <small>(a secret)</small></label><input type="text" name="cfg_oauth_client_secret" value="${String(cf.oauth_client_secret ?? '')}" placeholder="{{secret.OAUTH_CLIENT_SECRET}}" autocomplete="off"></div></div>
      <label>Scope <small>(optional)</small></label><input type="text" name="cfg_oauth_scope" value="${String(cf.oauth_scope ?? '')}" placeholder="api://orders/.default"></div>
    <script>(function(){var s=document.currentScript.parentNode,p=s.querySelector('[data-auth-pick]');p.addEventListener('change',function(){s.querySelectorAll('[data-auth]').forEach(function(d){d.hidden=d.getAttribute('data-auth')!==p.value})})})();</script>
  </details>`;
}

/** How an HTTP or API check connects: one IP version, a fixed address instead of DNS, a client certificate (mutual TLS), the oldest TLS allowed. */
function connectionOptions(c: CheckRow | undefined) {
  const cf = (c?.config ?? {}) as Record<string, unknown>;
  const said = [
    cf.ip_version ? `IPv${String(cf.ip_version)} only` : '',
    cf.resolve ? `connects to ${String(cf.resolve)}` : '',
    cf.client_cert ? 'client certificate' : '',
    cf.tls_min ? `TLS ${String(cf.tls_min)} or newer` : '',
  ].filter(Boolean);
  return html`<details class="adv" ${said.length ? raw('open') : ''}><summary><b>Connection</b> <span class="mut">${said.length ? said.join(' · ') : 'IP version, fixed address, client certificate, TLS version'}</span></summary>
    <div class="row"><div><label>IP version</label><select name="cfg_ip_version"><option value="">Any (as the system resolves it)</option><option value="4" ${cf.ip_version === '4' ? raw('selected') : ''}>IPv4 only</option><option value="6" ${cf.ip_version === '6' ? raw('selected') : ''}>IPv6 only</option></select></div>
    <div><label>Oldest TLS allowed</label><select name="cfg_tls_min"><option value="">The agent's default (1.2)</option><option value="1.2" ${cf.tls_min === '1.2' ? raw('selected') : ''}>TLS 1.2</option><option value="1.3" ${cf.tls_min === '1.3' ? raw('selected') : ''}>TLS 1.3 only</option></select></div></div>
    <label>Connect to <small>(an IP address used instead of DNS, such as one server behind a load balancer or a new server before the DNS change; the name is still used for TLS and the Host header)</small></label>
    <input type="text" name="cfg_resolve" value="${String(cf.resolve ?? '')}" placeholder="203.0.113.10">
    <div class="row"><div><label>Client certificate <small>(PEM, a secret)</small></label><input type="text" name="cfg_client_cert" value="${String(cf.client_cert ?? '')}" placeholder="{{secret.CLIENT_CERT}}" autocomplete="off"></div>
    <div><label>Its private key <small>(PEM, a secret)</small></label><input type="text" name="cfg_client_key" value="${String(cf.client_key ?? '')}" placeholder="{{secret.CLIENT_KEY}}" autocomplete="off"></div></div>
  </details>`;
}
