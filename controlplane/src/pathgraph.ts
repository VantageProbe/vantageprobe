// The path graph: when traffic takes more than one route to the same place, the picture is a graph, not a line. Each column is a position
// on the way, each node a router that answered there, and a link joins the routers that follow each other on a route, drawn thicker the more
// of the traffic took it. Routes split and join again, a branch that stops short while others arrive is red (amber when none does), and hovering a router lights the routes through it.
//
// The input is a list of whole routes (the flows one run probed, or the routes of recent runs) so the links are the real ones: two routers
// in neighbouring columns are joined only when some route went from one to the other.

import { fmtLatency } from './views';
import { shortOwner } from './ownername';

export interface GraphRoute {
  /** The router at each position, in order; null where nothing answered. A route that did not arrive stops early or ends in nulls. */
  ips: (string | null)[];
  /** How many flows (or runs) took it. */
  count: number;
  reached: boolean;
}

export interface GraphRouter {
  org?: string | null;
  asn?: number | null;
  rdns?: string | null;
  country?: string | null;
  avg_ms?: number | null;
  loss_pct?: number | null;
}

export type GraphState = 'ok' | 'warn' | 'bad' | 'off';

export interface GraphNode {
  id: string;
  col: number;
  /** Position within the column, top to bottom. */
  row: number;
  kind: 'agent' | 'router' | 'silent' | 'dest';
  /** The ribbon's icon name for it. */
  icon: string;
  title: string;
  sub: string;
  state: GraphState;
  /** Latency and loss, and how much of the traffic goes through it when not all of it does. */
  metrics: { k: string; v: string; tone?: string }[];
  /** Who owns it, for the bands under the picture; null when nothing answered. */
  owner: string | null;
  ownerSub?: string;
  /** How many of the flows (or runs) go through it, and out of how many. */
  count: number;
  /** Indexes into `routes` of the routes through it. */
  routes: number[];
  detail: [string, string][];
}

export interface GraphEdge {
  from: string;
  to: string;
  count: number;
  state: GraphState;
  routes: number[];
}

export interface PathGraph {
  /** One label per column: "Agent", "hop 3", "hops 4–6", the destination. */
  cols: string[];
  /** The tallest column, for the height of the drawing. */
  rows: number;
  total: number;
  unit: 'flows' | 'runs';
  nodes: GraphNode[];
  edges: GraphEdge[];
  routes: { count: number; reached: boolean; via: string }[];
}

const regions = new Intl.DisplayNames(['en'], { type: 'region' });
/** "United States" for "US"; the code itself when it is not one. */
export const countryName = (cc: string | null | undefined): string => {
  if (!cc) return '';
  try {
    return regions.of(cc) ?? cc;
  } catch {
    return cc;
  }
};

const cut = (s: string, k: number) => (s.length > k ? s.slice(0, k - 1) + '…' : s);
const SILENT = '*';

/** A short name for a router: who owns it, else its reverse DNS, else the address. */
function nameOf(ip: string, r: GraphRouter | undefined, col: number): string {
  if (r?.org === 'private') return col === 1 ? 'Gateway' : 'Private router';
  if (r?.org) return shortOwner(r.org);
  if (r?.rdns) return cut(r.rdns.split('.').slice(0, 2).join('.'), 22);
  return ip;
}

/** Who a router belongs to, for the bands: your own network, else its owner, else its AS number. */
const ownerOf = (r: GraphRouter | undefined): string | null =>
  r?.org === 'private' ? 'Your network' : (r?.org ?? (r?.asn ? `AS${r.asn}` : null));

/** The latency and loss of a router as the ribbon shows them. */
function* latency(r: GraphRouter | undefined) {
  if (r?.avg_ms) yield { k: 'Latency', v: ms(r.avg_ms) };
  const loss = r?.loss_pct ?? null;
  if (loss !== null && r)
    yield {
      k: 'Loss',
      v: `${Math.round(loss)}%`,
      tone: loss >= 5 ? 'warn' : loss > 0 ? 'warn' : 'ok',
    };
}

const ms = (v: number | null | undefined) => (v === null || v === undefined ? '' : fmtLatency(v));

/**
 * Builds the graph for the routes. `positions` are the hop numbers of the columns after the agent (so a silent stretch can say which hops it
 * covers), `lookup` says what is known about a router, and `target` names the destination.
 */
export function buildGraph(
  routes: GraphRoute[],
  positions: number[],
  agent: string,
  target: string,
  lookup: (ip: string) => GraphRouter | undefined,
  unit: 'flows' | 'runs',
): PathGraph | null {
  const used = routes.filter((r) => r.count > 0 && r.ips.some((ip) => ip !== null));
  if (used.length < 2) return null;
  const total = used.reduce((t, r) => t + r.count, 0);
  // an unreached route ends at the last router that answered; the nulls after it say nothing
  const trimmed = used.map((r) => {
    let end = r.ips.length;
    if (!r.reached) while (end > 0 && r.ips[end - 1] === null) end--;
    return { ...r, ips: r.ips.slice(0, end) };
  });
  const width = Math.max(...trimmed.map((r) => r.ips.length));

  // columns made only of silent routers, on every route, collapse into one stretch ("3 silent routers")
  const keysAt: Set<string>[] = Array.from({ length: width }, () => new Set<string>());
  for (const r of trimmed) r.ips.forEach((ip, i) => void keysAt[i].add(ip ?? SILENT));
  const lastCol = width - 1;
  const silentOnly = keysAt.map((k, i) => k.size === 1 && k.has(SILENT) && i < lastCol);
  const colOf: number[] = []; // position index -> drawn column (0 is the agent)
  const spans: { from: number; to: number }[] = []; // drawn column - 1 -> positions it covers
  for (let i = 0; i < width; i++) {
    if (i > 0 && silentOnly[i] && silentOnly[i - 1]) {
      colOf[i] = colOf[i - 1];
      spans[spans.length - 1].to = i;
    } else {
      colOf[i] = spans.length + 1;
      spans.push({ from: i, to: i });
    }
  }
  const cols = ['', ...spans.map(() => '')];
  const hopLabel = (s: { from: number; to: number }) => {
    const a = positions[s.from] ?? s.from + 1,
      b = positions[s.to] ?? s.to + 1;
    return a === b ? `hop ${a}` : `hops ${a}–${b}`;
  };
  spans.forEach((s, i) => {
    cols[i + 1] = hopLabel(s);
  });
  cols[0] = 'start';

  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const ensure = (id: string, make: () => Omit<GraphNode, 'count' | 'routes' | 'row'>) => {
    let n = nodes.get(id);
    if (!n) {
      n = { ...make(), row: 0, count: 0, routes: [] };
      nodes.set(id, n);
    }
    return n;
  };
  const agentNode = ensure('0|agent', () => ({
    id: '0|agent',
    col: 0,
    kind: 'agent',
    icon: 'agent',
    title: cut(agent, 24),
    sub: 'where the test runs',
    state: 'ok',
    metrics: [],
    owner: 'Your network',
    detail: [['Starts here', agent]],
  }));

  const addr = new Map<string, { ip: string; rdns: string | null }>(); // router node -> its address, for telling routers at one hop apart
  const ends = new Map<number, string>(); // route -> the id of its last node
  trimmed.forEach((r, ri) => {
    let prev = agentNode;
    prev.count += r.count;
    prev.routes.push(ri);
    r.ips.forEach((ip, i) => {
      const col = colOf[i];
      const isDest = r.reached && i === r.ips.length - 1 && ip !== null;
      const id = `${col}|${isDest ? 'dest' : (ip ?? SILENT)}`;
      if (id === prev.id) return; // another silent router in the same stretch
      const info = ip ? lookup(ip) : undefined;
      const node = ensure(id, () => {
        if (isDest)
          return {
            id,
            col,
            kind: 'dest' as const,
            icon: 'server',
            title: cut(target, 24),
            sub: ip as string,
            state: 'ok' as const,
            metrics: [...latency(info)],
            owner: ownerOf(info),
            ownerSub: info?.asn && info.org !== 'private' ? `AS${info.asn}` : undefined,
            detail: [['Address', ip as string]],
          };
        if (ip === null) {
          const span = spans[col - 1];
          const n = span.to - span.from + 1;
          return {
            id,
            col,
            kind: 'silent' as const,
            icon: 'unknown',
            title: n === 1 ? 'No reply' : `${n} silent routers`,
            sub: hopLabel(span),
            state: 'off' as const,
            metrics: [],
            owner: null,
            detail: [
              [
                'Why',
                'Many routers do not reply to probes. This is normal and says nothing about the path past them unless traffic stops arriving.',
              ],
            ],
          };
        }
        const lossy = (info?.loss_pct ?? 0) >= 5;
        addr.set(id, { ip, rdns: info?.rdns ?? null });
        return {
          id,
          col,
          kind: 'router' as const,
          icon:
            info?.org === 'private'
              ? col === 1
                ? 'gateway'
                : 'router'
              : info?.asn
                ? 'isp'
                : 'router',
          metrics: [...latency(info)],
          owner: ownerOf(info),
          ownerSub: info?.asn && info.org !== 'private' ? `AS${info.asn}` : undefined,
          title: nameOf(ip, info, col),
          sub: info?.asn && info.org !== 'private' ? `${ip} · AS${info.asn}` : ip,
          state: lossy ? ('warn' as const) : ('ok' as const),
          detail: [
            ['Address', ip],
            ...(info?.rdns ? [['Reverse DNS', info.rdns] as [string, string]] : []),
            ...(info?.org && info.org !== 'private'
              ? [['Owner', `${info.asn ? `AS${info.asn} ` : ''}${info.org}`] as [string, string]]
              : []),
            ...(info?.country && info.org !== 'private'
              ? [['Country', countryName(info.country)] as [string, string]]
              : []),
            ...(info?.avg_ms ? [['Latency', ms(info.avg_ms)] as [string, string]] : []),
            ...(lossy ? [['Loss', `${Math.round(info?.loss_pct ?? 0)}%`] as [string, string]] : []),
          ],
        };
      });
      node.count += r.count;
      node.routes.push(ri);
      const key = `${prev.id}>${id}`;
      const e = edges.get(key) ?? {
        from: prev.id,
        to: id,
        count: 0,
        state: 'ok' as const,
        routes: [],
      };
      e.count += r.count;
      e.routes.push(ri);
      edges.set(key, e);
      prev = node;
    });
    ends.set(ri, prev.id);
  });

  // a route that did not arrive stops at its last router: that router and the link into it are where the traffic is lost
  const unreached = new Set(trimmed.map((r, i) => (r.reached ? -1 : i)).filter((i) => i >= 0));
  // Red means some routes arrive and these do not. When none arrives the destination may just be ignoring the probes, so the end is amber.
  const noneArrives = unreached.size === trimmed.length;
  const stopped = noneArrives ? 'warn' : 'bad';
  for (const e of edges.values()) {
    // only a link that nothing arriving used is red: a shared link that also carries a lost flow is not where it is lost
    if (e.routes.every((ri) => unreached.has(ri))) e.state = stopped;
  }
  for (const [ri, id] of ends) {
    if (!unreached.has(ri)) continue;
    const n = nodes.get(id)!;
    if (n.kind === 'agent') continue;
    n.state = stopped;
    n.detail.push(
      noneArrives
        ? [
            'Last to answer',
            'Nothing answered beyond this router. The destination may be ignoring the probes: that does not by itself mean traffic is lost.',
          ]
        : [
            'Stops here',
            `${trimmed[ri].count} of ${total} ${unit} end at this router and do not arrive`,
          ],
    );
  }
  for (const n of nodes.values()) {
    if (n.kind !== 'agent' && n.count < total)
      n.metrics.push({ k: unit === 'flows' ? 'Flows' : 'Runs', v: `${n.count} of ${total}` });
    n.detail.push([
      'Carries',
      `${n.count} of ${total} ${unit} (${Math.round((n.count / total) * 100)}%)`,
    ]);
    n.routes = [...new Set(n.routes)];
  }

  // routers sharing a hop usually share an owner, so they are named by address
  const perCol = new Map<number, GraphNode[]>();
  for (const n of nodes.values())
    if (n.kind === 'router') perCol.set(n.col, [...(perCol.get(n.col) ?? []), n]);
  for (const list of perCol.values()) {
    if (list.length < 2) continue;
    for (const n of list) {
      const a = addr.get(n.id);
      if (a) n.title = cut(a.rdns ? a.rdns.split('.').slice(0, 2).join('.') : a.ip, 22);
    }
  }

  // order the nodes of each column so the links cross as little as possible: by the average position of what leads to them, a few sweeps
  const byCol: GraphNode[][] = Array.from({ length: cols.length }, () => []);
  for (const n of nodes.values()) byCol[n.col].push(n);
  byCol.forEach((c) => {
    c.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    c.forEach((n, i) => {
      n.row = i;
    });
  });
  const around = (n: GraphNode, dir: 1 | -1) => {
    let sum = 0,
      w = 0;
    for (const e of edges.values()) {
      const other = dir === -1 ? (e.to === n.id ? e.from : null) : e.from === n.id ? e.to : null;
      if (!other) continue;
      sum += nodes.get(other)!.row * e.count;
      w += e.count;
    }
    return w ? sum / w : n.row;
  };
  for (let sweep = 0; sweep < 4; sweep++) {
    const order =
      sweep % 2 === 0 ? [...byCol.keys()].slice(1) : [...byCol.keys()].slice(0, -1).reverse();
    const dir = sweep % 2 === 0 ? -1 : 1;
    for (const ci of order) {
      const c = byCol[ci];
      const want = new Map(c.map((n) => [n.id, around(n, dir as 1 | -1)]));
      c.sort((a, b) => want.get(a.id)! - want.get(b.id)! || b.count - a.count);
      c.forEach((n, i) => {
        n.row = i;
      });
    }
  }

  const via = trimmed.map((r) =>
    r.ips
      .map((ip, i) => (ip ? `${positions[i] ?? i + 1}: ${ip}` : null))
      .filter(Boolean)
      .join(' → '),
  );
  return {
    cols,
    rows: Math.max(...byCol.map((c) => c.length)),
    total,
    unit,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    routes: trimmed.map((r, i) => ({ count: r.count, reached: r.reached, via: via[i] })),
  };
}
