import type { FailureStory } from './explain';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { parseMtu, parseMultipath } from './netpath';
import { shortOwner } from './ownername';
import { spanText } from './spantext';
import { pathBlock } from './pathview';
import type { HopRow as PathHopRow } from './pathspec';
import {
  badge,
  esc,
  fmtBytes,
  fmtLatency,
  fmtLoss,
  fmtMs,
  html,
  raw,
  type Raw,
  timeAgo,
  when,
} from './views';
import type { RouteSummary } from './routehistory';
import type {
  HopRow,
  PagePerfRow,
  RunRequestRow,
  RunRow,
  RunStepRow,
  VisualResultRow,
} from './dbtypes';
import { VITALS, fmtVital, rate, type VitalDef } from './vitals';
import type { Score } from './experience';
import { PHASE_COLOR, SEQUENTIAL_TYPES, stepLabel, stepsHeading, stepsOfRun } from './stepphases';
import { fasterThanUsual, slowerThanUsual } from './why';

/** A step's name and how long it took: the two columns of `run_steps` the pages read. */
export type StepRow = Pick<RunStepRow, 'step' | 'ms'>;

/** The routes seen across recent runs: of the network path, and of the path to the proxy. */
export interface RoutesSeen {
  path: RouteSummary | null;
  proxy: RouteSummary | null;
  /** Where the measuring agent's network is: a "container" starts every path at the container. */
  network?: string | null;
}

export type SelRun = {
  score?: Score | null;
  visual?: VisualResultRow[];
  why?: string;
  changes?: string;
  story?: FailureStory | null;
  routes?: RoutesSeen;
  run: RunRow;
  steps: StepRow[];
  perf: PagePerfRow[];
  hops: HopRow[];
  requests: RunRequestRow[];
  files: { shots: string[]; videos: string[]; traces: string[] };
  /** What this agent usually sees for each step (see usualSteps), when there is enough history to say. */
  usual?: Record<string, number>;
  /** For a browser check: the runs of the same agent right before and right after this one (see besideRun). */
  beside?: { prev: string | null; next: string | null };
};

/**
 * What the check page does in the browser before it is first painted (without the class `js` every panel shows): it opens the tab the address
 * names. After that it switches the tabs, hides and shows the series a chart legend toggles, and keeps the period, the section and the place on
 * the page when the agent is changed. It listens on the document, so what a live update puts in works like the rest.
 */
export const PAGE_SCRIPT = `(function () {
  var d = document, KEY = 'vantageprobe-agent-switch', open = '';
  function all(what, work) { d.querySelectorAll(what).forEach(work) }
  function known(name) { return name && d.querySelector('[data-panel="' + name + '"]') }
  function paint() {
    all('[data-tab]', function (t) {
      var on = t.dataset.tab === open;
      t.classList.toggle('on', on);
      t.setAttribute('aria-selected', on);
    });
    all('[data-panel]', function (p) { p.classList.toggle('on', p.dataset.panel === open) });
    all('[data-toggle]', function (b) {
      all('[data-series="' + b.dataset.toggle + '"]', function (e) { e.style.display = b.classList.contains('off') ? 'none' : '' });
    });
  }
  function show(name) {
    open = name;
    paint();
    history.replaceState(history.state, '', '#' + name);
    dispatchEvent(new Event('resize'));
  }
  window.showTab = show;
  d.documentElement.classList.add('js');
  var bar = d.querySelector('.tabbar'), asked = location.hash.slice(1);
  if (asked === 'transaction' || asked === 'chart') asked = 'performance';
  if (bar) show(known(asked) ? asked : bar.dataset.def);
  addEventListener('hashchange', function () { if (known(location.hash.slice(1))) show(location.hash.slice(1)) });
  d.addEventListener('pulse:updated', paint);
  d.addEventListener('click', function (e) {
    var t = e.target.closest('[data-tab], [data-toggle], a[data-keephash]');
    if (!t || e.defaultPrevented) return;
    if (t.dataset.tab) return show(t.dataset.tab);
    if (t.dataset.toggle) { t.classList.toggle('off'); return paint() }
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    var u = new URL(t.href), here = new URLSearchParams(location.search);
    ['range', 'from', 'to'].forEach(function (k) { if (here.get(k)) u.searchParams.set(k, here.get(k)) });
    try { sessionStorage.setItem(KEY, JSON.stringify({ p: location.pathname, y: scrollY, t: Date.now() })) } catch (x) {}
    location.href = u.pathname + u.search + location.hash;
  });
  try {
    var saved = JSON.parse(sessionStorage.getItem(KEY));
    sessionStorage.removeItem(KEY);
    if (saved && saved.p === location.pathname && Date.now() - saved.t < 15000) addEventListener('load', function () { scrollTo(0, saved.y) });
  } catch (x) {}
})()`;

/** A run as the lists show it: when, which test, which agent, how it went. */
export type RunListRow = Pick<
  RunRow,
  'uid' | 'ts' | 'test_id' | 'agent_id' | 'status' | 'error' | 'duration_ms'
> & { check_name?: string | null }; // the check's name now; test_id is what it was called when the run was made

/** pick: where a run's link goes when the page picks a run in place (the check page does), instead of the run's own page. */
export function runsTable(
  rows: RunListRow[],
  showCheck = true,
  pick?: (uid: string) => string, // an empty address means the run has no page of its own
  compact = 0, // show this many first; the rest wait behind "Show all" (public/runsfilter.js)
): Raw {
  const failed = rows.filter((r) => r.status === 'failed').length;
  const hasDetail = rows.some((r) => r.error);
  const bar =
    compact && rows.length
      ? html`<div class="runs-bar" data-runsbar data-limit="${compact}"><span class="mut" data-runscount></span><span class="grow"></span>${failed ? html`<label class="chk"><input type="checkbox" data-failedonly> Failed only <span class="mut">${failed}</span></label>` : ''}${rows.length > compact ? html`<button type="button" class="sm" data-showall>Show all ${rows.length}</button>` : ''}</div>`
      : '';
  return html`${bar}<div class="card flush">${
    rows.length
      ? html`<table><thead><tr><th style="padding-left:18px">When</th>${showCheck ? html`<th>Check</th>` : ''}<th>Agent</th><th>Status</th><th class="n">Duration</th>${hasDetail ? html`<th>Detail</th>` : ''}</tr></thead><tbody>
    ${rows.map(
      (
        r,
      ) => html`<tr data-status="${r.status}"><td style="padding-left:18px">${pick ? (pick(r.uid) ? html`<a href="${pick(r.uid)}" data-pick>${when(r.ts)}</a>` : when(r.ts)) : html`<a href="/runs/${r.uid}">${when(r.ts)}</a>`}</td>${showCheck ? html`<td>${r.check_name ?? r.test_id}</td>` : ''}<td>${r.agent_id}</td>
      <td>${badge(r.status)}</td><td class="n">${fmtMs(r.duration_ms)}</td>${hasDetail ? html`<td class="mut">${r.error ?? ''}</td>` : ''}</tr>`,
    )}</tbody></table>`
      : html`<div class="empty"><b>No runs</b>Results show up here as agents report them.</div>`
  }</div>`;
}

export function waterfall(reqs: RunRequestRow[]): Raw {
  if (!reqs.length) return html`<p class="mut">No request timings were captured for this run.</p>`;
  const rows = [...reqs].sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0));
  const span = Math.max(1, ...rows.map((r) => (r.start_ms ?? 0) + (r.total_ms ?? 0)));
  const pct = (ms: number) => ((ms / span) * 100).toFixed(2);
  const bar = (r: RunRequestRow) => {
    let x = r.start_ms ?? 0;
    const segs: string[] = [];
    for (const [k, cls] of [
      ['blocked_ms', 'blk'],
      ['dns_ms', 'dns'],
      ['connect_ms', 'con'],
      ['ssl_ms', 'ssl'],
      ['wait_ms', 'wai'],
      ['receive_ms', 'rec'],
    ] as const) {
      const w = Math.max(0, r[k] ?? 0);
      if (w > 0) {
        segs.push(
          `<i class="${cls}" style="left:${pct(x)}%;width:${Math.max(0.3, Number(pct(w)))}%"></i>`,
        );
        x += w;
      }
    }
    if (!segs.length)
      segs.push(
        `<i class="rec" style="left:${pct(r.start_ms ?? 0)}%;width:${Math.max(0.3, Number(pct(r.total_ms ?? 0)))}%"></i>`,
      );
    return segs.join('');
  };
  const group = (key: 'domain' | 'provider') => {
    const m = new Map<string, { n: number; bytes: number; ms: number }>();
    for (const r of rows) {
      const k = r[key] || '(none)';
      const g = m.get(k) ?? { n: 0, bytes: 0, ms: 0 };
      g.n++;
      g.bytes += r.bytes ?? 0;
      g.ms += r.total_ms ?? 0;
      m.set(k, g);
    }
    return [...m.entries()].sort((a, b) => b[1].ms - a[1].ms);
  };
  const breakdown = (
    title: string,
    key: 'domain' | 'provider',
  ) => html`<div><h2>${title}</h2><p class="mut" style="margin:-6px 0 6px">Click a row to filter the waterfall.</p><table><tr><th>${key}</th><th class="n">Requests</th><th class="n">Bytes</th><th class="n">Total time</th></tr>
    ${group(key)
      .slice(0, 15)
      .map(
        ([k, g]) =>
          html`<tr class="clk" ${raw(key === 'domain' ? `data-iwf-domain="${esc(k)}"` : `data-iwf-provider="${esc(k)}"`)} title="Filter the waterfall to ${k}"><td>${k}</td><td class="n">${g.n}</td><td class="n">${fmtBytes(g.bytes)}</td><td class="n">${fmtMs(g.ms)}</td></tr>`,
      )}</table></div>`;
  const fallback = html`<div class="lg mut">Phases:<i class="blk"></i>blocked<i class="dns"></i>DNS<i class="con"></i>connect<i class="ssl"></i>TLS<i class="wai"></i>wait (server)<i class="rec"></i>download · scale ${fmtMs(span)}</div>
    <table style="margin-top:8px"><tr><th>Request</th><th class="n">Status</th><th class="n">Size</th><th class="n">Time</th><th style="width:48%">Timeline</th></tr>
    ${rows.slice(0, 200).map(
      (r) => html`<tr><td class="mono" title="${r.url}">${r.method ?? ''} ${(() => {
        try {
          const u = new URL(r.url ?? '');
          return u.hostname + u.pathname.slice(0, 40);
        } catch {
          return String(r.url).slice(0, 50);
        }
      })()}</td>
      <td class="n">${r.status ?? '–'}</td><td class="n">${fmtBytes(r.bytes)}</td><td class="n">${fmtMs(r.total_ms)}</td><td><div class="wf">${raw(bar(r))}</div></td></tr>`,
    )}</table>
    ${rows.length > 200 ? html`<p class="mut">Showing the first 200 of ${rows.length} requests.</p>` : ''}`;
  const spec = {
    span,
    rows: rows.slice(0, 5000).map((r) => ({
      m: r.method ?? '',
      u: String(r.url ?? ''),
      s: r.status ?? null,
      b: r.bytes ?? null,
      t: r.total_ms ?? 0,
      o: r.start_ms ?? 0,
      bl: Math.max(0, r.blocked_ms ?? 0) || undefined,
      ph: [r.dns_ms ?? 0, r.connect_ms ?? 0, r.ssl_ms ?? 0, r.wait_ms ?? 0, r.receive_ms ?? 0],
      d: r.domain ?? '',
      p: r.provider ?? '',
      y: r.resource_type ?? '',
    })),
  };
  return html`<div class="iwf" data-spec="${JSON.stringify(spec)}">${fallback}</div>
    <div class="row" style="margin-top:18px">${breakdown('By domain', 'domain')}${breakdown('By provider', 'provider')}</div>`;
}

// ---- blocks shared by the run page and the check page tabs ----
export type RunBits = {
  routes?: RoutesSeen;
  steps: StepRow[];
  perf: PagePerfRow[];
  hops: HopRow[];
  requests: RunRequestRow[];
  files: { shots: string[]; videos: string[]; traces: string[] };
  /** What this agent usually sees for each step (see usualSteps), when there is enough history to say. */
  usual?: Record<string, number>;
};

/** Says which run a card is about: when it ran, from which agent, and how long ago, so a path or a number is never undated. */
export const measuredAt = (r: Pick<RunRow, 'ts' | 'agent_id'>) =>
  html`<p class="mut path-when">Measured <b>${when(r.ts)}</b> (${timeAgo(r.ts)})${r.agent_id ? html` from <b>${r.agent_id}</b>` : ''}.</p>`;

/**
 * When the network path of a run was measured, if not while the check ran. An agent uses a path it knows for some minutes, for every run to the
 * same place, and after a failure it measures the path once more.
 */
export const pathTime = (r: Pick<RunRow, 'ts' | 'extra'>): Date | null => {
  const at = Date.parse(String(r.extra?.data?.path_measured_at ?? ''));
  return Number.isNaN(at) ? null : new Date(at);
};
const pathMeasured = (r: Pick<RunRow, 'ts' | 'agent_id'>, at: Date) => {
  const apart = at.getTime() - new Date(r.ts).getTime();
  return html`<p class="mut path-when">Measured <b>${when(at)}</b>, ${spanText(Math.abs(apart))} ${apart < 0 ? 'before' : 'after'} the run began${r.agent_id ? html`, from <b>${r.agent_id}</b>` : ''}.</p>`;
};

/** Said once, under the network path: an agent in a container starts its paths at the container, not at the host. */
export const containerNote = (network?: string | null) =>
  network === 'container'
    ? html`<details class="adv path-netns"><summary>This agent runs in a container, so the first hops are Docker’s, not your network</summary>
        <p class="mut" style="margin:6px 0 0">To measure from the host, run the agent on the host network (the bundled stack does; otherwise <span class="mono">--network host</span>), or let it trace from the host’s network (<span class="mono">TRACE_NETNS=host</span>). See Agents in the documentation.</p></details>`
    : '';

/**
 * The routers that have answered at each position on the way across recent runs. A position that shows more than one address is one hop
 * with several nodes: the traffic took different routes in different runs, or is shared across equal routes.
 */
export const routesCard = (s: RouteSummary | null | undefined, what: 'path' | 'proxy') => {
  if (!s) return '';
  if (s.runs < 2)
    return html`<p class="mut routes-wait">Routes seen over the recent runs will be listed here once this has been measured a second time: which routers answered at each position, how often, and when each last did.</p>`;
  const varying = s.hops.filter((h) => h.varies).length;
  const share = (n: number) => Math.round((100 * n) / s.runs);
  // shut when the route is steady (nothing to look at), open when it changed or one position was answered by several routers
  return html`<details class="routes-fold" ${s.changes || s.networkChanges || varying ? raw('open') : ''}><summary class="routes-h">Routes seen over the last ${s.runs} runs <span class="mut">${s.networkChanges ? 'the path changed' : s.changes ? 'routes changed inside the same networks' : 'no change'}</span></summary>
    <div class="card routes">
      <p class="mut" style="margin:0 0 10px">From ${when(s.from)} to ${when(s.to)}. ${
        s.networkChanges
          ? html`The path through the networks <b>changed ${s.networkChanges} time${s.networkChanges === 1 ? '' : 's'}</b>, last at ${when(s.lastNetworkChange)}.`
          : s.changes
            ? html`The traffic crossed the same networks in every run. Inside them it took <b>${s.paths.length} different routes</b> (equal routes share the load), which is not a change of path.`
            : 'The route did not change.'
      } ${
        varying
          ? html`<b>${varying} position${varying === 1 ? '' : 's'}</b> on the way answered from more than one router.`
          : 'Every position was answered by the same router in every run.'
      }</p>
      <table class="rt"><thead><tr><th class="n">Hop</th><th>Routers that answered at this position</th></tr></thead><tbody>
      ${s.hops.map(
        (
          h,
        ) => html`<tr class="${h.varies ? 'varies' : ''}"><td class="n">${h.hop}${h.varies ? html`<div><span class="badge warn" title="More than one router answered at this position">varies</span></div>` : ''}</td>
        <td>${h.routers.map(
          (
            r,
          ) => html`<div class="node"><span class="mono">${r.ip ?? 'no reply'}</span> ${r.org ? html`<span class="mut">${r.asn ? `AS${r.asn} ` : ''}${r.org}</span>` : r.rdns ? html`<span class="mut mono">${r.rdns}</span>` : ''}
            <span class="share" role="img" aria-label="answered in ${share(r.seen)}% of runs"><i style="width:${share(r.seen)}%"></i></span>
            <span class="mut">${r.seen} of ${s.runs} runs${h.routers.length > 1 ? html`, last ${when(r.last)}` : ''}</span></div>`,
        )}</td></tr>`,
      )}</tbody></table>
      <details class="adv" ${varying ? raw('open') : ''}><summary><b>Why can one hop show more than one address?</b></summary>
        <p class="mut" style="margin:0 0 6px">A hop is a position on the way: hop 4 is the fourth router. Between two places there are often several equal routes, and routers share traffic across them, so one run passes through one router at hop 4 and the next run through another. They are the same hop with different nodes, which is why each router that answered there is listed with how many of the runs it answered in.</p>
        <p class="mut" style="margin:0 0 6px">${what === 'proxy' ? 'This is the path from the agent to the proxy only; what happens beyond the proxy is not visible from here.' : 'The path is measured towards the destination from this agent only.'} The path is traced by its own probes, separate from the ones that measure the check, so it shows a route traffic can take and not necessarily the one a given request took. A position that shows no address means nothing answered: many routers ignore these probes, which does not by itself mean traffic is lost there.</p></details>
    </div></details>`;
};

/** The proxy address when the path of this run is the path to the check's proxy (the check goes through one), else null. */
export const proxyOfPath = (r: RunRow): string | null => {
  const data = (
    r.extra as {
      data?: { proxy?: { used?: boolean; address?: string }; path_target?: string };
    } | null
  )?.data;
  const px = data?.proxy;
  return px?.used && px.address && data?.path_target && px.address.startsWith(data.path_target)
    ? px.address
    : null;
};

/** The host (and port, when it is not the scheme's own) a check talks to: what the path graph labels its far end with, not the whole address. */
export const destinationOf = (r: Pick<RunRow, 'target'>): string => {
  const t = String(r.target ?? '');
  try {
    return new URL(t).host || t;
  } catch {
    return t;
  }
};

type PathHops = HopRow[] | PathHopRow[];

/** Who owns a router, as a readable name with its AS number; the registry's whole name is on hover. */
const ownerCell = (asn?: number | null, org?: string | null) =>
  org
    ? html`<span title="${org}" style="white-space:nowrap">${asn ? `AS${asn} ` : ''}${shortOwner(org, 40)}</span>`
    : asn
      ? `AS${asn}`
      : '';

/** A reverse DNS name that can be long: cut to the column, the whole name on hover. */
const rdnsCell = (name?: string | null) =>
  name
    ? html`<span title="${name}" style="display:inline-block;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom">${name}</span>`
    : '';

/** A router that answers its own probe much more slowly than the routers after it: the delay is in how it answers, not in the path. */
const slowToAnswer = (hops: { ip: string | null; avg_ms: number | string | null }[], i: number) => {
  const avg = (h: (typeof hops)[number]) => (h.ip !== null ? Number(h.avg_ms) : NaN);
  const me = avg(hops[i]);
  const later = hops
    .slice(i + 1)
    .map(avg)
    .filter((v) => v > 0);
  if (!(me > 0) || !later.length) return false;
  const peak = Math.max(...later);
  return me >= 2 * peak && me - peak >= 5;
};

/**
 * The hop an address answered at before. The same router at two positions is a loop, or one router with several interfaces, or a NAT that
 * answers for what is behind it: not always a fault, and worth knowing about when a path looks strange.
 */
const seenAgain = (hops: { hop: number; ip: string | null }[], i: number): number | null => {
  const ip = hops[i].ip;
  if (ip === null) return null;
  const before = hops.slice(0, i).find((h) => h.ip === ip);
  return before ? before.hop : null;
};

/** What a hop's row says about it: a verdict, a router seen at an earlier hop too, or a router that is slow to answer. */
const hopBadges = (hops: HopRow[], i: number): Raw | '' => {
  const h = hops[i];
  const several = Array.isArray(h.alts) && h.alts.length > 1;
  const again = several ? null : seenAgain(hops, i);
  const parts = [
    again !== null
      ? html`<span class="badge" title="The same router answered at hop ${again} too. That is a loop, or a router with several interfaces, or a NAT answering for what is behind it: not always a fault.">also hop ${again}</span> `
      : '',
    h.verdict === 'problem'
      ? html`<span class="badge bad">Problem</span>`
      : h.verdict === 'ignored'
        ? html`<span class="badge warn">Rate-limited</span>`
        : !several && slowToAnswer(hops, i)
          ? html`<span class="badge" title="This router answers the probe sent to it more slowly than the routers after it. Routers answer such probes at low priority, so the delay is in how it answers, not in the path.">slow to answer</span>`
          : '',
  ];
  return parts.some(Boolean) ? html`${parts}` : '';
};

/** The table of hops under a path: the same columns, in the same units, wherever a path is drawn (a check's route or the route to its proxy). */
export const hopTable = (hops: PathHops) => {
  const rows = hops as HopRow[];
  const badges = rows.map((_, i) => hopBadges(rows, i));
  // a column with nothing in it is left out, so the table keeps to its card
  const showVerdict = badges.some(Boolean);
  return html`
      <table style="margin-top:12px"><tr><th class="n">Hop</th><th>IP</th><th>Owner</th><th>Reverse DNS</th><th class="n">Loss</th><th class="n">Avg</th><th class="n">Best</th><th class="n">Worst</th><th class="n">Jitter</th>${showVerdict ? html`<th>Verdict</th>` : ''}</tr>
      ${(hops as HopRow[]).map((h, hi) => {
        // several routers answered at this hop: one summary row with the latency spread, then a row per router
        const alts = Array.isArray(h.alts) ? h.alts : [];
        const several = alts.length > 1;
        const owners = new Set(alts.map((a) => (a.asn ? `AS${a.asn} ` : '') + (a.org ?? '')));
        const lat = alts.map((a) => Number(a.avg_ms)).filter((v) => Number.isFinite(v) && v > 0);
        const spread =
          several && lat.length > 1 && Math.max(...lat) - Math.min(...lat) >= 1
            ? `${fmtLatency(Math.min(...lat))} – ${fmtLatency(Math.max(...lat))}`
            : fmtLatency(h.avg_ms);
        return html`<tr><td class="n">${h.hop}</td><td class="mono">${several ? html`<span class="mut">${alts.length} routers</span>` : (h.ip ?? 'no reply')}</td><td>${several ? (owners.size === 1 ? ownerCell(alts[0].asn, alts[0].org) : '') : ownerCell(h.asn, h.org)}</td><td class="mono">${several ? '' : rdnsCell(h.rdns)}</td>
        <td class="n">${fmtLoss(h.loss_pct)}</td><td class="n">${spread}</td><td class="n">${fmtLatency(h.best_ms)}</td><td class="n">${fmtLatency(h.worst_ms)}</td><td class="n">${fmtLatency(h.jitter_ms)}</td>
        ${showVerdict ? html`<td>${badges[hi]}</td>` : ''}</tr>
        ${(Array.isArray(h.alts) ? h.alts : []).map(
          (a: {
            ip: string;
            flows: number;
            loss_pct: number;
            avg_ms: number;
            asn?: number;
            org?: string;
            rdns?: string;
          }) => html`<tr class="alt"><td></td><td class="mono">${a.ip}</td><td>${ownerCell(a.asn, a.org)}</td><td class="mono">${rdnsCell(a.rdns)}</td>
          <td class="n">${fmtLoss(a.loss_pct)}</td><td class="n">${fmtLatency(a.avg_ms)}</td><td colspan="3" class="mut">answered on ${a.flows} flow${a.flows === 1 ? '' : 's'}</td>${showVerdict ? html`<td></td>` : ''}</tr>`,
        )}`;
      })}</table>`;
};

/** One path, drawn one way: its heading, when and from where it was measured, the picture, the table, and the routes seen over recent runs. */
export const pathSection = (o: {
  title: string;
  hops: PathHops;
  r: RunRow;
  dest: string;
  multipath?: ReturnType<typeof parseMultipath>;
  mtu?: ReturnType<typeof parseMtu>;
  routes?: RouteSummary | null;
  routesKind: 'path' | 'proxy';
  network?: string | null;
  /** Leave out "Measured … from …" when the card above already said it. */
  dated?: boolean;
  /** When the path was measured, if not while the check ran (see pathTime). This is always said. */
  at?: Date | null;
  /** One run was picked: the graph draws that run's own path, not the routes of the recent runs merged (those are listed under it). */
  own?: boolean;
}) =>
  html`<h2>${o.title}</h2>${o.at ? pathMeasured(o.r, o.at) : o.dated === false ? '' : measuredAt(o.r)}${o.own ? html`<p class="mut small" style="margin:-4px 0 8px">The path of this run alone. The routes the recent runs took are listed below.</p>` : ''}${containerNote(o.network)}<div class="card">${pathBlock(o.hops as PathHopRow[], o.r.agent_id ?? '', o.dest, o.multipath, o.mtu, o.own ? null : o.routes, o.r.status === 'passed')}<details class="adv hoptable"><summary>Hop by hop, with owner and reverse DNS</summary>${hopTable(o.hops)}</details></div>${routesCard(o.routes, o.routesKind)}`;

export const hopsCard = (d: RunBits, r: RunRow, own = false, dated = true) =>
  d.hops.length
    ? pathSection({
        title: proxyOfPath(r) ? 'Path to the proxy' : 'Network path',
        hops: d.hops,
        r,
        dest: proxyOfPath(r) ?? destinationOf(r),
        multipath: parseMultipath(
          (r.extra as { data?: { multipath?: unknown } } | null)?.data?.multipath,
        ),
        mtu: parseMtu((r.extra as { data?: { mtu?: unknown } } | null)?.data?.mtu),
        routes: d.routes?.path,
        routesKind: 'path',
        network: d.routes?.network,
        own,
        dated,
        at: pathTime(r),
      })
    : '';

/** The colour of a step wherever it is drawn: a request's phases keep theirs, other steps take the series colours in turn. */
const stepColor = (step: string, i: number) => PHASE_COLOR[step] ?? `var(--s${(i % 6) + 1})`;

/**
 * Where the time of a run went, in one place: a bar of the steps in order, then a row per step with its time, its share of the run,
 * what this agent usually sees for it and the difference. The small bar in each row is this run's time with a mark where it usually is,
 * so a step that grew stands out without reading a number.
 */
export const stepsCard = (d: RunBits, r?: RunRow) => {
  const steps = stepsOfRun(d.steps, r?.suite, r?.duration_ms);
  if (!steps.length) return '';
  const suite = r?.suite;
  const parts = steps.filter((s) => s.step !== 'TOTAL');
  // the steps of these kinds follow one another, so each is a share of the run
  const adds = !!suite && SEQUENTIAL_TYPES.has(suite) && parts.length >= 2;
  const sum = parts.reduce((n, s) => n + s.ms, 0);
  const usual = d.usual ?? {};
  const hasUsual = parts.some((s) => usual[s.step] !== undefined);
  const scale = Math.max(1, ...parts.map((s) => Math.max(s.ms, usual[s.step] ?? 0)));
  const heading = stepsHeading(suite);
  const change = (ms: number, u: number | undefined) => {
    if (u === undefined) return html`<td class="n mut">–</td>`;
    const diff = ms - u;
    const tone = slowerThanUsual(ms, u) ? 'bad' : fasterThanUsual(ms, u) ? 'ok' : 'mut';
    return html`<td class="n delta ${tone}">${Math.abs(diff) < 1 ? '±0 ms' : `${diff > 0 ? '+' : '−'}${fmtMs(Math.abs(diff))}`}</td>`;
  };
  const bar =
    adds && sum > 0
      ? html`<div class="phasebar" role="img" aria-label="Where the time went: ${parts.map((s) => `${stepLabel(s.step, suite)} ${fmtMs(s.ms)}`).join(', ')}">${parts.map((s, i) => html`<i class="ph ph-${s.step}" style="flex:${Math.max(s.ms, sum * 0.01)} 1 0;background:${stepColor(s.step, i)}" title="${stepLabel(s.step, suite)}: ${fmtMs(s.ms)}"></i>`)}</div>`
      : '';
  return html`<h2>${heading}</h2><div class="card">${bar}<table class="steptable"><tr><th>${suite === 'http' ? 'Phase' : heading === 'Steps' ? 'Step' : 'Measure'}</th><th class="n">Time</th>${adds ? html`<th class="n">Share</th>` : ''}${hasUsual ? html`<th class="n" title="The median of this agent’s passed runs over the last 7 days">Usual</th><th class="n">Change</th>` : ''}<th class="vscol"><span class="sr">${hasUsual ? 'This run, with a mark at the usual time' : 'Relative duration'}</span></th></tr>
      ${steps.map((s) => {
        const i = parts.indexOf(s);
        const u = usual[s.step];
        if (s.step === 'TOTAL')
          return html`<tr class="tot"><td>${stepLabel(s.step, suite)}</td><td class="n">${fmtMs(s.ms)}</td>${adds ? html`<td class="n">100%</td>` : ''}${hasUsual ? html`<td class="n">${u === undefined ? '–' : fmtMs(u)}</td>${change(s.ms, u)}` : ''}<td></td></tr>`;
        return html`<tr><td>${adds ? html`<i class="swatch" style="background:${stepColor(s.step, i)}"></i>` : ''}${stepLabel(s.step, suite)}</td><td class="n">${fmtMs(s.ms)}</td>${adds ? html`<td class="n mut">${sum > 0 ? `${Math.round((s.ms / sum) * 100)}%` : '–'}</td>` : ''}${hasUsual ? html`<td class="n mut">${u === undefined ? '–' : fmtMs(u)}</td>${change(s.ms, u)}` : ''}<td><div class="vsbar"><i style="width:${Math.max(1, (s.ms / scale) * 100).toFixed(1)}%;background:${adds ? stepColor(s.step, i) : 'var(--ink2)'}"></i>${u === undefined ? '' : html`<b style="left:${((u / scale) * 100).toFixed(1)}%" title="Usually ${fmtMs(u)}"></b>`}</div></td></tr>`;
      })}</table>${hasUsual ? html`<p class="mut steptable-note">Usual is the median of this agent’s passed runs over the last 7 days. A change is marked when a step is at least 50 ms and 30% away from it.</p>` : ''}</div>`;
};

/** One Core Web Vital with its rating: green when good, amber when it needs work, red when poor. */
export const vitalCell = (p: PagePerfRow, v: VitalDef) => {
  const raw = p[v.key];
  if (raw === null || raw === undefined) return html`<td class="n mut">–</td>`;
  const x = Number(raw);
  const r = rate(v, x);
  return html`<td class="n"><span class="vital ${r}" title="${v.name}: ${r === 'good' ? 'good' : r === 'ok' ? 'needs improvement' : 'poor'} (good is up to ${fmtVital(v, v.good)}, poor is over ${fmtVital(v, v.poor)})">${fmtVital(v, x)}</span></td>`;
};

/** The table of web vitals and page timing, without a heading, for the place that supplies its own. */
export const perfBody = (perf: PagePerfRow[]) =>
  html`<div class="card"><table><tr><th>Page</th>${VITALS.map((v) => html`<th class="n" title="${v.name}: ${v.hint}">${v.short}</th>`)}<th class="n">DOM ready</th><th class="n">Load</th></tr>
      ${perf.map((p) => html`<tr><td>${p.page}</td>${VITALS.map((v) => vitalCell(p, v))}<td class="n">${fmtMs(p.dom_content_ms)}</td><td class="n">${fmtMs(p.load_ms)}</td></tr>`)}</table>
      <p class="mut" style="margin:8px 0 0;font-size:12.5px">LCP, CLS and INP are Google's Core Web Vitals. Each page is measured when the test finishes with it; INP only appears when the test clicked or typed something.</p></div>`;

export const perfCard = (d: RunBits, _r?: RunRow) =>
  d.perf.length ? html`<h2>Web vitals and page timing</h2>${perfBody(d.perf)}` : '';

export const waterfallCard = (d: RunBits, _r?: RunRow) =>
  d.requests.length ? html`<h2>Waterfall</h2><div class="card">${waterfall(d.requests)}</div>` : '';

/** A picture the test or a step chose to take, not a filmstrip frame (those belong on the timeline). */
export const isTestShot = (name: string) => !/(?:^|\/)film-\d+-\d+\.jpe?g$/i.test(name);

export const evidenceCard = (d: RunBits, r: RunRow) =>
  r.report_path || d.files.shots.some(isTestShot) || d.files.videos.length
    ? html`<h2>Evidence from the browser</h2><div class="card">
      ${
        r.report_path
          ? html`<p><a class="btn pri" href="/artifacts/${r.report_path}" target="_blank">Open full Playwright report (trace viewer, steps, network)</a>
        ${d.files.traces.map((t) => html` <a class="btn" href="/artifacts/${r.uid}/${t}">trace.zip</a>`)}</p>`
          : ''
      }
      ${d.files.videos.map((v) => html`<video controls preload="metadata" style="max-width:640px;display:block;margin-bottom:12px" src="/artifacts/${r.uid}/${v}"></video>`)}
      ${d.files.shots.filter(isTestShot).map((s) => html`<a href="/artifacts/${r.uid}/${s}" target="_blank"><img class="shot" loading="lazy" src="/artifacts/${r.uid}/${s}" alt="screenshot"></a>`)}</div>`
    : '';

export const errorsCard = (_d: RunBits, r: RunRow) => {
  const extra = r.extra ?? {};
  const netErrs = [...(extra.network?.failed ?? []), ...(extra.network?.httpErrors ?? [])];
  return netErrs.length || extra.console?.errors?.length
    ? html`<h2>Errors seen</h2><div class="card">
      ${netErrs.length ? html`<b>Network</b><table><tr><th>URL</th><th>Status / failure</th></tr>${netErrs.slice(0, 25).map((e: { url?: string; status?: number; failure?: string }) => html`<tr><td class="mono">${e.url}</td><td>${e.status ?? e.failure}</td></tr>`)}</table>` : ''}
      ${extra.console?.errors?.length ? html`<b>Console</b><pre>${(extra.console.errors as string[]).slice(0, 25).join('\n')}</pre>` : ''}</div>`
    : '';
};

/** The experience score of a run: the number, a bar, and the parts it is made of (what each measured and how much it earned). */
export const scoreBlock = (s: Score | null | undefined) =>
  !s
    ? ''
    : html`<div class="card score ${s.rating}"><div class="score-main"><div class="score-n" aria-label="Experience score ${s.score} out of 100"><b>${s.score}</b><span>/100</span></div>
  <div class="score-bar" role="presentation"><i style="width:${s.score}%"></i></div><div class="score-t"><b>Experience score</b> <span class="mut">${s.rating === 'good' ? 'a good run' : s.rating === 'ok' ? 'room to improve' : 'a poor run'}</span></div></div>
  <details><summary>What it is made of</summary><table><tr><th>Part</th><th class="n">Earned</th><th>What it saw</th></tr>
  ${s.parts.map((p) => html`<tr><td>${p.label}</td><td class="n">${p.earned} / ${p.possible}</td><td>${p.note}</td></tr>`)}</table>
  <p class="mut" style="margin:8px 0 0;font-size:12.5px">Parts that do not apply to this run are left out; the score is the share of what could have been earned.</p></details></div>`;

/** Each screenshot compared with its baseline: the three pictures, how much changed, and (for someone who can edit checks) a button to accept the change. */
export const visualCard = (visual: VisualResultRow[] | undefined, r: RunRow, canEdit: boolean) => {
  if (!visual?.length) return '';
  const label: Record<string, [string, string]> = {
    match: ['matches', 'ok'],
    diff: ['changed', 'bad'],
    size: ['changed size', 'bad'],
    new: ['new baseline', 'info'],
    skipped: ['not compared', 'warn'],
  };
  const pct = (v: unknown) => (Number(v) < 0.01 && Number(v) > 0 ? '<0.01' : String(Number(v)));
  return html`${visual.map((v) => {
    const [text, tone] = label[v.status] ?? [v.status, 'info'];
    const shot = v.shot ? `/artifacts/${r.uid}/${v.shot}` : '';
    const diff = v.diff ? `/artifacts/${r.uid}/${v.diff}` : '';
    const base =
      v.baseline_id && v.status !== 'new'
        ? `/runs/${r.uid}/visual/baseline.png?name=${encodeURIComponent(v.name)}`
        : '';
    const detail =
      v.status === 'diff'
        ? `${pct(v.diff_pct)}% of the pixels changed (${Number(v.changed_px).toLocaleString('en-US')} of ${(Number(v.width) * Number(v.height)).toLocaleString('en-US')}); the tolerance is ${Number(v.tolerance)}%`
        : v.status === 'match'
          ? `${pct(v.diff_pct)}% changed, within the tolerance of ${Number(v.tolerance)}%`
          : (v.note ?? '');
    return html`<div class="card vis"><div class="sp"><b class="mono">${v.name}</b><span class="badge ${tone === 'info' ? '' : tone}">${text}</span><span class="mut">${detail}</span>
      ${canEdit && (v.status === 'diff' || v.status === 'size') ? html`<form class="right" method="post" action="/runs/${r.uid}/visual/accept" data-confirm-title="Use this picture as the baseline?" data-confirm="Future runs are compared against it." data-confirm-ok="Accept" data-confirm-tone="plain"><input type="hidden" name="name" value="${v.name}"><button class="btn">Accept as the new baseline</button></form>` : ''}</div>
      ${base && shot ? html`<div class="vsl" data-base="${base}" data-now="${shot}" data-diff="${diff}"></div>` : ''}
      <div class="vis-row">${base ? html`<figure><a href="${base}" target="_blank"><img loading="lazy" src="${base}" alt="Baseline picture of ${v.name}"></a><figcaption>Baseline</figcaption></figure>` : ''}
        ${shot ? html`<figure><a href="${shot}" target="_blank"><img loading="lazy" src="${shot}" alt="This run's picture of ${v.name}"></a><figcaption>This run</figcaption></figure>` : ''}
        ${diff ? html`<figure><a href="${diff}" target="_blank"><img loading="lazy" src="${diff}" alt="What changed in ${v.name}"></a><figcaption>What changed</figcaption></figure>` : ''}</div></div>`;
  })}`;
};
