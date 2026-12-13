// What the path ribbon (public/pathribbon.js) draws for the hops of a network path: the nodes, the
// stretches owned by one network, the
// latency each hop adds, and the one sentence worth reading first. Pure functions, so the logic is
// testable without a browser.
import { analyzeBranches, type MultiPath, type PathMtu } from './netpath';
import { fmtLatency, fmtLoss } from './views';
import { shortOwner } from './ownername';
import {
  buildGraph,
  countryName,
  type GraphRoute,
  type GraphRouter,
  type PathGraph,
} from './pathgraph';
import type { RouteSummary } from './routehistory';

export interface HopRow {
  hop: number;
  ip: string | null;
  loss_pct: number | string | null;
  avg_ms: number | string | null;
  best_ms?: number | string | null;
  worst_ms?: number | string | null;
  jitter_ms?: number | string | null;
  asn?: number | null;
  org?: string | null;
  rdns?: string | null;
  country?: string | null;
  verdict?: string | null;
  sent?: number | null;
  alts?: HopAltRow[] | null;
}
/** A router that answered at a hop on some of the flows when several were probed. */
export interface HopAltRow {
  ip: string;
  flows: number;
  loss_pct: number;
  avg_ms: number;
  asn?: number | null;
  org?: string | null;
  rdns?: string | null;
  country?: string | null;
}
export interface Branch {
  /** The router's address: what it is known by when the title is a name. */
  ip: string;
  title: string;
  sub: string;
  share: string;
  state: 'ok' | 'warn' | 'bad';
  text: string;
}
export interface RibbonNode {
  icon: string;
  title: string;
  sub: string;
  state: 'ok' | 'warn' | 'bad' | 'off';
  metrics: { k: string; v: string; tone?: string }[];
  detail: [string, string][];
  badge?: string;
  branches?: Branch[];
}
export interface RibbonSpec {
  nodes: RibbonNode[];
  links: { state: string; label: string }[];
  bands: { from: number; to: number; label: string; sub?: string }[];
  profile: { label: string; ms: number | null; delta: number; state: string }[];
  note?: string;
  /** Set when traffic takes more than one route: drawn as a graph of routers and the links between them, in place of the single line. */
  graph?: PathGraph;
}

const num = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null;
/** "3 minutes ago", for a moment in the past. */
const sinceText = (d: Date) => {
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  return s < 90
    ? 'just now'
    : s < 5400
      ? `${Math.round(s / 60)} min ago`
      : s < 129600
        ? `${Math.round(s / 3600)} h ago`
        : `${Math.round(s / 86400)} days ago`;
};
const cut = (s: string, k: number) => (s.length > k ? s.slice(0, k - 1) + '…' : s);
export { fmtLatency };
const isPrivateOrg = (h: HopRow) => h.org === 'private';

/** The owner of a router as a second line under its address: "Google · AS15169", or what is known of it. */
const ownerLine = (org?: string | null, asn?: number | null): string =>
  [
    org && org !== 'private' ? shortOwner(org) : org === 'private' ? 'private' : '',
    asn ? `AS${asn}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

/** A short human name for a hop: who owns it, else its reverse DNS, else the address. */
function nameOf(h: HopRow): string {
  if (h.org && !isPrivateOrg(h)) return shortOwner(h.org);
  if (h.rdns) return cut(h.rdns.split('.').slice(0, 2).join('.'), 22);
  return h.ip ?? 'no reply';
}

/**
 * Builds the ribbon for a path. `agent` is where it starts, `target` what it reaches. Routers that
 * did not answer are folded into one
 * node ("3 routers did not answer"), because a dotted gap says more than three identical grey
 * circles. The last hop is the destination
 * itself when it answered; when it did not, a destination node marks where the path should have
 * ended.
 */
export function hopSpec(
  hops: HopRow[],
  agent: string,
  target: string,
  multipath?: MultiPath,
  mtu?: PathMtu,
  seen?: RouteSummary | null,
  /** The check itself succeeded in this run: the destination is reachable whatever the trace probes found. */
  passed?: boolean,
): RibbonSpec {
  const sorted = [...hops].sort((a, b) => a.hop - b.hop);
  const nodes: RibbonNode[] = [];
  const owners: (string | null)[] = [];
  const ownerSub: (string | undefined)[] = [];
  const profile: RibbonSpec['profile'] = [];
  const links: RibbonSpec['links'] = [];
  let prevMs: number | null = null;
  let silent = 0;
  let firstSilentHop = 0;
  const last = sorted.length ? sorted[sorted.length - 1] : null;
  const reached = !!last && last.ip !== null;

  nodes.push({
    icon: 'agent',
    title: agent,
    sub: 'where the test runs',
    state: 'ok',
    metrics: [],
    detail: [['Starts here', agent]],
  });
  owners.push('Your network');
  ownerSub.push(undefined);
  profile.push({ label: agent, ms: 0, delta: 0, state: 'ok' });

  const flushSilent = () => {
    if (!silent) return;
    nodes.push({
      icon: 'unknown',
      title: silent === 1 ? 'No reply' : `${silent} silent routers`,
      sub:
        silent === 1
          ? `hop ${firstSilentHop}`
          : `hops ${firstSilentHop}–${firstSilentHop + silent - 1}`,
      state: 'off',
      metrics: [],
      detail: [
        [
          'Why',
          'Many routers do not reply to probes. This is normal and says nothing about the path past them unless loss continues to the destination.',
        ],
      ],
    });
    owners.push(null);
    ownerSub.push(undefined);
    links.push({ state: 'off', label: '' });
    profile.push({ label: 'no reply', ms: null, delta: 0, state: 'off' });
    silent = 0;
  };

  sorted.forEach((h, i) => {
    if (h.ip === null) {
      if (!silent) firstSilentHop = h.hop;
      silent++;
      if (i < sorted.length - 1 || reached) return;
    }
    if (h.ip === null) {
      flushSilent();
      return;
    } // a silent last hop: the destination node below stands in for it
    flushSilent();
    const avg = num(h.avg_ms),
      loss = num(h.loss_pct) ?? 0,
      jit = num(h.jitter_ms);
    const isLast = h === last;
    const priv = isPrivateOrg(h);
    const state: RibbonNode['state'] =
      h.verdict === 'problem'
        ? 'bad'
        : h.verdict === 'ignored'
          ? 'warn'
          : loss > 0 && h.verdict !== 'ignored'
            ? 'warn'
            : 'ok';
    const delta = avg !== null && prevMs !== null ? Math.max(0, avg - prevMs) : 0;
    const n: RibbonNode = {
      icon: isLast
        ? 'server'
        : priv
          ? nodes.length === 1
            ? 'gateway'
            : 'router'
          : h.asn
            ? 'isp'
            : 'router',
      title: isLast
        ? cut(target, 24)
        : priv
          ? nodes.length === 1
            ? 'Gateway'
            : 'Private router'
          : nameOf(h),
      sub: isLast ? h.ip : priv ? h.ip : h.asn ? `AS${h.asn}` : h.ip,
      state,
      metrics: [],
      detail: [
        ['Hop', String(h.hop)],
        ['Address', h.ip],
        ...(h.rdns ? [['Reverse DNS', h.rdns] as [string, string]] : []),
        ...(h.org && !priv
          ? [['Owner', `${h.asn ? `AS${h.asn} ` : ''}${h.org}`] as [string, string]]
          : []),
        ...(h.country && !priv ? [['Country', countryName(h.country)] as [string, string]] : []),
      ],
    };
    if (avg !== null) n.metrics.push({ k: 'Latency', v: fmtLatency(avg) });
    n.metrics.push({
      k: 'Loss',
      v: fmtLoss(loss),
      tone: loss >= 5 ? (h.verdict === 'ignored' ? 'warn' : 'bad') : loss > 0 ? 'warn' : 'ok',
    });
    if (jit !== null && jit >= 1) n.metrics.push({ k: 'Jitter', v: fmtLatency(jit) });
    const best = num(h.best_ms),
      worst = num(h.worst_ms);
    if (best !== null) n.detail.push(['Best', fmtLatency(best)]);
    if (worst !== null) n.detail.push(['Worst', fmtLatency(worst)]);
    if (h.verdict === 'problem')
      n.detail.push(['Verdict', 'Loss starts here and continues to the destination']);
    if (h.verdict === 'ignored')
      n.detail.push([
        'Verdict',
        'Loss here is the router rate-limiting probes; later hops are fine',
      ]);
    if (state === 'bad') n.badge = '!';
    const alts = Array.isArray(h.alts) && h.alts.length > 1 ? h.alts : null;
    if (alts) {
      const total = multipath?.flows ?? alts.reduce((t, a) => t + a.flows, 0);
      n.branches = alts.map((a) => {
        const via = multipath?.paths.filter((p) => p.ips[i] === a.ip) ?? [];
        const broken = via.length > 0 && via.every((p) => !p.reached);
        const lossy = (num(a.loss_pct) ?? 0) >= 5;
        return {
          ip: a.ip,
          title: a.rdns ? cut(a.rdns.split('.').slice(0, 2).join('.'), 22) : a.ip,
          sub: ownerLine(a.org, a.asn),
          share: `${a.flows} of ${total}`,
          state: broken ? 'bad' : lossy ? 'warn' : 'ok',
          text: [
            num(a.avg_ms) ? fmtLatency(num(a.avg_ms)) : '',
            lossy ? `${Math.round(num(a.loss_pct) ?? 0)}% loss` : '',
            broken ? 'does not reach the destination' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        };
      });
      const owners = new Set(alts.map((a) => a.org ?? a.ip));
      n.title = owners.size === 1 && h.org && !priv ? nameOf(h) : `${alts.length} routes`;
      n.sub = `${alts.length} routers · hop ${h.hop}`;
      n.badge = `×${alts.length}`;
      n.detail.push(
        ...n.branches.map((b): [string, string] => [
          `Via ${b.ip}`,
          `${b.share} paths${b.text ? ' · ' + b.text : ''}`,
        ]),
      );
      if (n.branches.some((b) => b.state === 'bad')) {
        n.state = 'bad';
        n.badge = '!';
      } else if (n.state === 'ok' && n.branches.some((b) => b.state === 'warn')) n.state = 'warn';
    }
    // across recent runs more than one router answered at this position: the same hop with several nodes. (When one run probed several
    // paths at once, the branches above are the better account of it.)
    const history = !alts ? seen?.hops.find((x) => x.hop === h.hop) : undefined;
    if (history?.varies && seen) {
      const answered = history.routers.filter((r) => r.ip !== null);
      n.branches = answered.map((r) => ({
        ip: r.ip as string,
        title: r.rdns ? cut(r.rdns.split('.').slice(0, 2).join('.'), 22) : (r.ip as string),
        sub: ownerLine(r.org, r.asn),
        share: `${r.seen} of ${seen.runs}`,
        state: 'ok' as const,
        text: `last answered ${sinceText(r.last)}`,
      }));
      n.title = `${answered.length} routers`;
      n.sub = `hop ${h.hop} · over ${seen.runs} runs`;
      n.badge = `×${answered.length}`;
      n.detail.push(
        ...n.branches.map((b): [string, string] => [
          `Via ${b.ip}`,
          `answered in ${b.share} runs · ${b.text}`,
        ]),
      );
    }
    nodes.push(n);
    owners.push(
      isLast
        ? priv
          ? 'Your network'
          : (h.org ?? null)
        : priv
          ? 'Your network'
          : (h.org ?? (h.asn ? `AS${h.asn}` : null)),
    );
    ownerSub.push(isLast || priv ? undefined : h.asn ? `AS${h.asn}` : undefined);
    links.push({
      state: state === 'bad' ? 'bad' : state === 'warn' ? 'warn' : 'ok',
      label: delta >= 1 ? `+${Math.round(delta)} ms` : '',
    });
    profile.push({ label: n.title, ms: avg, delta, state });
    if (avg !== null) prevMs = avg;
  });
  flushSilent();
  if (!reached) {
    nodes.push({
      icon: 'server',
      title: cut(target, 24),
      sub: 'not reached',
      state: 'bad',
      badge: '!',
      metrics: [],
      detail: [['Why', 'The last probe never came back from the destination.']],
    });
    owners.push(null);
    ownerSub.push(undefined);
    links.push({ state: 'bad', label: '' });
    profile.push({ label: target, ms: null, delta: 0, state: 'bad' });
  }
  // links[i] joins node i and i+1; the agent node has no hop before it
  if (links.length !== nodes.length - 1) {
    while (links.length < nodes.length - 1) links.push({ state: 'ok', label: '' });
    links.length = nodes.length - 1;
  }

  // bands: consecutive nodes with the same owner; a node that did not answer belongs to the stretch
  // it sits inside
  let prevOwner: string | null = null;
  const resolved = owners.map((o) => {
    if (o === null) return prevOwner;
    prevOwner = o;
    return o;
  });
  const bands: RibbonSpec['bands'] = [];
  let from = 0;
  for (let i = 1; i <= resolved.length; i++) {
    if (i === resolved.length || resolved[i] !== resolved[from]) {
      if (resolved[from] !== null)
        bands.push({ from, to: i - 1, label: resolved[from] as string, sub: ownerSub[from] });
      from = i;
    }
  }

  return {
    nodes,
    links,
    bands,
    profile,
    note: pathNote(sorted, nodes, profile, reached, multipath, mtu, seen, passed),
    graph: routeGraph(sorted, agent, target, multipath, seen),
  };
}

/** The graph of the routes taken, from the flows one run probed when they differ, else from the routes of the recent runs when those do. */
function routeGraph(
  sorted: HopRow[],
  agent: string,
  target: string,
  multipath?: MultiPath,
  seen?: RouteSummary | null,
): PathGraph | undefined {
  const known = new Map<string, GraphRouter>();
  const learn = (ip: string | null | undefined, r: GraphRouter) => {
    if (ip)
      known.set(ip, {
        ...known.get(ip),
        ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== undefined)),
      });
  };
  for (const h of sorted) {
    learn(h.ip, {
      org: h.org,
      asn: h.asn,
      rdns: h.rdns,
      country: h.country,
      avg_ms: num(h.avg_ms),
      loss_pct: num(h.loss_pct),
    });
    for (const a of Array.isArray(h.alts) ? h.alts : [])
      learn(a.ip, {
        org: a.org,
        asn: a.asn,
        rdns: a.rdns,
        country: a.country,
        avg_ms: num(a.avg_ms),
        loss_pct: num(a.loss_pct),
      });
  }
  for (const hop of seen?.hops ?? [])
    for (const r of hop.routers) learn(r.ip, { org: r.org, asn: r.asn, rdns: r.rdns });
  const lookup = (ip: string) => known.get(ip);

  if (multipath?.diverged && multipath.paths.length > 1) {
    const routes: GraphRoute[] = multipath.paths.map((p) => ({
      ips: p.ips,
      count: p.flows,
      reached: p.reached,
    }));
    return (
      buildGraph(
        routes,
        sorted.map((h) => h.hop),
        agent,
        target,
        lookup,
        'flows',
      ) ?? undefined
    );
  }
  if (seen && seen.paths.length > 1) {
    const positions = [...new Set(seen.paths.flatMap((p) => p.hops.map((h) => h.hop)))].sort(
      (a, b) => a - b,
    );
    const routes: GraphRoute[] = seen.paths.map((p) => {
      const at = new Map(p.hops.map((h) => [h.hop, h.ip]));
      const ips = positions.map((n) => at.get(n) ?? null);
      return { ips, count: p.runs, reached: ips[ips.length - 1] !== null };
    });
    return buildGraph(routes, positions, agent, target, lookup, 'runs') ?? undefined;
  }
  return undefined;
}

/** The sentence worth reading first: where the path breaks, or where most of the delay is added, or that it is healthy. */
export function pathNote(
  hops: HopRow[],
  nodes: RibbonNode[],
  profile: RibbonSpec['profile'],
  reached: boolean,
  multipath?: MultiPath,
  mtu?: PathMtu,
  seen?: RouteSummary | null,
  passed?: boolean,
): string | undefined {
  const problem = hops.find((h) => h.verdict === 'problem');
  // Loss that starts inside the path and goes on to the destination is forwarding loss: packets are dropped on the way, and the network is
  // where to look. Loss at the destination alone is terminal loss: the path before it is clean and the destination (its firewall, load
  // balancer, application) drops the probes. The two have different owners, so they are not worded alike.
  if (problem && problem === hops[hops.length - 1])
    return `The path is clean up to the destination, which drops ${fmtLoss(num(problem.loss_pct) ?? 0)} of the probes sent to it. The loss is at the destination itself (its firewall, load balancer or application), not on the way.`;
  if (problem)
    return `Loss starts at hop ${problem.hop} (${nameOf(problem)}) and continues to the destination, so packets are dropped on the way, at or just past that router.`;
  const sustained = sustainedLoss(seen);
  if (sustained)
    return `The destination dropped ${fmtLoss(sustained.avg)} of the probes over the last ${sustained.runs} runs (${sustained.withLoss} of them lost some). A loss that small does not show in one run, and it is what real-time traffic such as calls and video notices.`;
  const br = analyzeBranches(multipath, hops);
  if (br.summary) return br.summary;
  if (mtu?.silent && mtu.bytes)
    return `Packets larger than ${mtu.bytes} bytes are dropped without a reply. Small requests work and large ones stall, which looks like a page that hangs.`;
  if (!reached) {
    const lossOnRouters = hops.some((h) => h.ip !== null && (num(h.loss_pct) ?? 0) > 0);
    const caveat = lossOnRouters
      ? ' Loss on the routers before it cannot be told from rate limiting.'
      : '';
    return passed
      ? `The check itself succeeded, so the destination is reachable: it only ignores the probes that trace the path (many hosts do).${caveat} Everything up to the last router that answered is shown.`
      : `The destination did not answer these probes (many hosts ignore them).${caveat} Everything up to the last router that answered is shown.`;
  }
  let top = -1;
  let topDelta = 0;
  let total = 0;
  profile.forEach((p, i) => {
    total = Math.max(total, p.ms ?? 0);
    if (p.delta > topDelta) {
      topDelta = p.delta;
      top = i;
    }
  });
  if (top > 0 && topDelta >= 15 && total > 0 && topDelta / total >= 0.4)
    return `Most of the delay is added at ${profile[top].label}: +${Math.round(topDelta)} ms of the ${Math.round(total)} ms total.`;
  if (multipath?.diverged)
    return `${multipath.flows} flows probed, ${multipath.paths.length} different routes seen, and all of them reach the destination.`;
  return nodes.some((n) => n.state === 'warn')
    ? 'Some routers drop probes but later hops are fine: that is ICMP rate limiting, not a fault on the path.'
    : 'Every stretch of the path looks healthy.';
}

/**
 * A loss at the destination that is small and steady, seen over many runs: a single run sends a handful of probes and cannot show a few
 * percent, but forty runs can. From 2% it is a strong sign of trouble for real-time traffic; below 0.5% it is noise and is not shown.
 */
export const SUSTAINED_LOSS_PCT = 2;
const NOTICEABLE_LOSS_PCT = 0.5;
function sustainedLoss(seen?: RouteSummary | null) {
  const d = seen?.destLoss;
  return d && d.runs >= 5 && d.avg >= SUSTAINED_LOSS_PCT ? d : null;
}

/** A line of facts above the ribbon: how many hops and networks, the total delay, the worst loss. */
export function pathFacts(
  hops: HopRow[],
  multipath?: MultiPath,
  mtu?: PathMtu,
  seen?: RouteSummary | null,
): { label: string; value: string; tone?: 'warn' | 'bad' }[] {
  const answered = hops.filter((h) => h.ip !== null);
  const networks = new Set(
    answered
      .filter((h) => !isPrivateOrg(h))
      .map((h) => h.org ?? (h.asn ? `AS${h.asn}` : null))
      .filter(Boolean),
  );
  const lastAvg =
    [...answered]
      .reverse()
      .map((h) => num(h.avg_ms))
      .find((v) => v !== null) ?? null;
  const out: { label: string; value: string; tone?: 'warn' | 'bad' }[] = [
    { label: hops.length === 1 ? 'hop' : 'hops', value: String(hops.length) },
  ];
  if (networks.size)
    out.push({ label: networks.size === 1 ? 'network' : 'networks', value: String(networks.size) });
  if (lastAvg !== null) out.push({ label: 'to the destination', value: fmtLatency(lastAvg) });
  if (multipath?.diverged) {
    const bad = multipath.broken > 0;
    out.push({
      label: bad
        ? `routes, ${multipath.broken} of ${multipath.flows} flows do not arrive`
        : 'routes',
      value: String(multipath.paths.length),
      tone: bad ? 'bad' : undefined,
    });
  }
  if (mtu?.bytes)
    out.push({
      label: mtu.silent ? 'path MTU, larger packets dropped silently' : 'path MTU',
      value: String(mtu.bytes),
      ...(mtu.silent
        ? { tone: 'bad' as const }
        : mtu.bytes < 1500
          ? { tone: 'warn' as const }
          : {}),
    });
  // loss at the destination, or loss that starts at a router and continues to it; loss on a router with clean hops after it shows on its row
  const destination = hops[hops.length - 1];
  const destLoss = destination?.ip !== null ? (num(destination?.loss_pct) ?? 0) : 0;
  const problem = hops.find((h) => h.verdict === 'problem');
  if (problem && problem !== destination)
    out.push({
      label: `loss from hop ${problem.hop}`,
      value: fmtLoss(num(problem.loss_pct) ?? 0),
      tone: 'bad',
    });
  else if (destLoss > 0)
    out.push({
      label: 'loss at the destination',
      value: fmtLoss(destLoss),
      tone: destLoss >= 5 ? 'bad' : 'warn',
    });
  const over = seen?.destLoss;
  if (over && over.runs >= 5 && over.avg >= NOTICEABLE_LOSS_PCT)
    out.push({
      label: `destination loss over ${over.runs} runs`,
      value: fmtLoss(over.avg),
      tone: over.avg >= SUSTAINED_LOSS_PCT ? 'bad' : 'warn',
    });
  const jit = answered.map((h) => num(h.jitter_ms) ?? 0);
  if (jit.length && Math.max(...jit) >= 5)
    out.push({ label: 'worst jitter', value: fmtLatency(Math.max(...jit)), tone: 'warn' });
  return out;
}

export interface RedirectHop {
  from: string;
  status: number;
  to: string;
  ms: number;
  via?: string; // the proxy this request went through; absent when it was direct
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};
const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return cut(x.pathname + x.search, 26) || '/';
  } catch {
    return '';
  }
};

/**
 * The redirects a request went through, drawn with the same ribbon as a network path: the address
 * asked for, each address it was sent on to (with
 * the status that sent it and the time that hop took on the link), and the page it ended on.
 * `finalStatus` colours the last node.
 */
export function redirectSpec(
  chain: RedirectHop[],
  finalUrl: string,
  finalStatus: number | null,
  finalVia = '',
): RibbonSpec {
  const nodes: RibbonNode[] = [];
  const links: RibbonSpec['links'] = [];
  const first = chain[0];
  nodes.push({
    icon: 'globe',
    title: hostOf(first.from),
    sub: pathOf(first.from),
    state: 'ok',
    metrics: [],
    detail: [
      ['Address', first.from],
      ['Reached', first.via ? `through the proxy ${first.via}` : 'directly'],
    ],
  });
  chain.forEach((h, i) => {
    const last = i === chain.length - 1;
    const ok = finalStatus === null || (finalStatus >= 200 && finalStatus < 400);
    const sameSite = hostOf(h.from) === hostOf(h.to);
    const upgrade = h.from.startsWith('http://') && h.to.startsWith('https://') && sameSite;
    links.push({ state: h.ms >= 1000 ? 'warn' : 'ok', label: `${h.status} \u00b7 ${h.ms} ms` });
    nodes.push({
      icon: last ? (ok ? 'app' : 'unknown') : 'proxy',
      title: hostOf(h.to),
      sub: pathOf(h.to),
      state: last && !ok ? 'bad' : 'ok',
      badge: last && !ok ? '!' : undefined,
      metrics:
        last && finalStatus !== null
          ? [{ k: 'Answered', v: String(finalStatus), tone: ok ? 'ok' : 'bad' }]
          : [],
      detail: [
        ['Address', h.to],
        ['Sent here by', `${h.status} from ${h.from}`],
        [
          'Reached',
          (chain[i + 1] ? chain[i + 1].via : finalVia)
            ? `through the proxy ${chain[i + 1] ? chain[i + 1].via : finalVia}`
            : 'directly',
        ],
        ...(upgrade ? [['Note', 'upgrade from http to https'] as [string, string]] : []),
        ...(!sameSite ? [['Note', 'a different site'] as [string, string]] : []),
      ],
    });
  });
  void finalUrl;
  const total = chain.reduce((a, h) => a + h.ms, 0);
  const note =
    chain.length >= 4
      ? `${chain.length} redirects before the page: each one is a full round trip the visitor waits for.`
      : total >= 1000
        ? `Redirects alone take ${(total / 1000).toFixed(1)} s before the page starts to load.`
        : undefined;
  return { nodes, links, bands: [], profile: [], note };
}

/** Facts above a redirect chain. */
export function redirectFacts(
  chain: RedirectHop[],
): { label: string; value: string; tone?: 'warn' | 'bad' }[] {
  const total = chain.reduce((a, h) => a + h.ms, 0);
  const out: { label: string; value: string; tone?: 'warn' | 'bad' }[] = [
    {
      label: chain.length === 1 ? 'redirect' : 'redirects',
      value: String(chain.length),
      tone: chain.length >= 4 ? 'warn' : undefined,
    },
    {
      label: 'spent redirecting',
      value: fmtLatency(total),
      tone: total >= 1000 ? 'warn' : undefined,
    },
  ];
  const sites = new Set(chain.flatMap((h) => [hostOf(h.from), hostOf(h.to)]));
  if (sites.size > 1)
    out.push({ label: sites.size === 2 ? 'sites' : 'sites', value: String(sites.size) });
  return out;
}
