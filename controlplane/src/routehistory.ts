import type { Db } from './db';

/** A router that answered at one position on the way: how often, and when it was first and last seen answering there. */
export interface SeenRouter {
  ip: string | null; // null: the position was reached but nothing answered
  org: string | null;
  asn: number | null;
  rdns: string | null;
  seen: number; // in how many of the runs
  first: Date;
  last: Date;
}

/** One position on the way (the third router, say) and every router that has answered at it. */
export interface SeenHop {
  hop: number;
  routers: SeenRouter[];
  /** More than one address has answered here: the traffic took different routes in different runs. */
  varies: boolean;
}

/** What the recent runs of one check from one agent say about the route their traffic took. */
export interface RouteSummary {
  runs: number;
  from: Date;
  to: Date;
  hops: SeenHop[];
  /** The distinct routes the runs took, most used first: what the path graph draws when they differ. */
  paths: { hops: RunHops['hops']; runs: number; last: Date }[];
  /** How many times the route differed from the run before it, and when it last did. */
  changes: number;
  lastChange: Date | null;
  /** Changes in the path through the networks crossed. Different routers inside one network (equal-cost routes) are not a change. */
  networkChanges: number;
  lastNetworkChange: Date | null;
  /** How many different paths through the networks the runs took. */
  networkPaths: number;
  /** What the destination lost over these runs: one run of a few probes cannot show a small loss, many runs can. Null when no run says. */
  destLoss: { runs: number; withLoss: number; avg: number } | null;
}

/** The networks a run crossed, in order: an owner once however many of its routers answered, and a router with no known owner by its address. */
export function networkPath(hops: RunHops['hops']): string {
  const seq: string[] = [];
  for (const h of hops) {
    if (h.ip === null) continue;
    const token = h.asn ? `AS${h.asn}` : h.org === 'private' ? 'private' : (h.org ?? h.ip);
    if (seq[seq.length - 1] !== token) seq.push(token);
  }
  return seq.join('>');
}

export interface RunHops {
  ts: Date;
  /** What share of the probes sent to the destination went unanswered in this run, when it is known. */
  destLoss?: number | null;
  hops: {
    hop: number;
    ip: string | null;
    org?: string | null;
    asn?: number | null;
    rdns?: string | null;
  }[];
}

/**
 * Folds the hop lists of several runs into one view: for each position, the routers that answered there and how often. Two runs that went
 * through different routers at the same position are the same hop with two nodes, not two different paths.
 */
export function summariseRoutes(runs: RunHops[]): RouteSummary | null {
  const usable = runs.filter((r) => r.hops.length).sort((a, b) => a.ts.getTime() - b.ts.getTime());
  if (!usable.length) return null;
  const byHop = new Map<number, Map<string, SeenRouter>>();
  let changes = 0;
  let lastChange: Date | null = null;
  let previous = '';
  let networkChanges = 0;
  let lastNetworkChange: Date | null = null;
  let previousNetworks = '';
  const networks = new Set<string>();
  const routes = new Map<string, { hops: RunHops['hops']; runs: number; last: Date }>();
  for (const run of usable) {
    const route = run.hops.map((h) => h.ip ?? '*').join('>');
    const known = routes.get(route);
    if (known) {
      known.runs++;
      known.last = run.ts;
    } else routes.set(route, { hops: run.hops, runs: 1, last: run.ts });
    if (previous && route !== previous) {
      changes++;
      lastChange = run.ts;
    }
    previous = route;
    const crossed = networkPath(run.hops);
    networks.add(crossed);
    if (previousNetworks && crossed !== previousNetworks) {
      networkChanges++;
      lastNetworkChange = run.ts;
    }
    previousNetworks = crossed;
    for (const h of run.hops) {
      const at = byHop.get(h.hop) ?? new Map<string, SeenRouter>();
      byHop.set(h.hop, at);
      const key = h.ip ?? '*';
      const known = at.get(key);
      if (known) {
        known.seen++;
        known.last = run.ts;
        known.org ??= h.org ?? null;
        known.asn ??= h.asn ?? null;
        known.rdns ??= h.rdns ?? null;
      } else
        at.set(key, {
          ip: h.ip,
          org: h.org ?? null,
          asn: h.asn ?? null,
          rdns: h.rdns ?? null,
          seen: 1,
          first: run.ts,
          last: run.ts,
        });
    }
  }
  const hops = [...byHop.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hop, at]) => {
      const routers = [...at.values()].sort(
        (a, b) => b.seen - a.seen || (a.ip ?? '').localeCompare(b.ip ?? ''),
      );
      return { hop, routers, varies: routers.filter((r) => r.ip !== null).length > 1 };
    });
  // only a destination that answered can show loss: one that never replied says nothing, so those runs are left out
  const lossy = usable
    .filter((r) => r.hops[r.hops.length - 1]?.ip !== null)
    .map((r) => r.destLoss)
    .filter((v): v is number => typeof v === 'number');
  return {
    runs: usable.length,
    from: usable[0].ts,
    to: usable[usable.length - 1].ts,
    hops,
    paths: [...routes.values()].sort((a, b) => b.runs - a.runs),
    changes,
    lastChange,
    networkChanges,
    lastNetworkChange,
    networkPaths: networks.size,
    destLoss: lossy.length
      ? {
          runs: lossy.length,
          withLoss: lossy.filter((v) => v > 0).length,
          avg: lossy.reduce((a, b) => a + b, 0) / lossy.length,
        }
      : null,
  };
}

const RUNS = 40; // how many recent runs a view looks back over

/** The route of the network path of a check, from the hops stored with each run. */
export async function pathHistory(
  db: Db,
  checkId: string,
  agentId: string,
): Promise<RouteSummary | null> {
  const { rows } = await db.query<{
    uid: string;
    ts: Date;
    dest_loss_pct: number | string | null;
    hop: number;
    ip: string | null;
    org: string | null;
    asn: number | null;
    rdns: string | null;
  }>(
    `WITH last AS (SELECT uid, ts, dest_loss_pct FROM runs WHERE check_id = $1 AND agent_id = $2 AND path_sig IS NOT NULL ORDER BY ts DESC LIMIT ${RUNS})
     SELECT l.uid, l.ts, l.dest_loss_pct, h.hop, h.ip, h.org, h.asn, h.rdns FROM last l JOIN hops h ON h.run_uid = l.uid ORDER BY l.ts, h.hop`,
    [checkId, agentId],
  );
  const runs = new Map<string, RunHops>();
  for (const r of rows) {
    const run = runs.get(r.uid) ?? {
      ts: new Date(r.ts),
      destLoss: r.dest_loss_pct === null ? null : Number(r.dest_loss_pct),
      hops: [],
    };
    run.hops.push({ hop: Number(r.hop), ip: r.ip, org: r.org, asn: r.asn, rdns: r.rdns });
    runs.set(r.uid, run);
  }
  return summariseRoutes([...runs.values()]);
}

/** The route to the proxy of a check, from the hops each run kept in its result. */
export async function proxyHistory(
  db: Db,
  checkId: string,
  agentId: string,
): Promise<RouteSummary | null> {
  const { rows } = await db.query<{ ts: Date; hops: unknown }>(
    `SELECT ts, extra->'data'->'proxy'->'hops' AS hops FROM runs
     WHERE check_id = $1 AND agent_id = $2 AND extra->'data'->'proxy'->'hops' IS NOT NULL ORDER BY ts DESC LIMIT ${RUNS}`,
    [checkId, agentId],
  );
  return summariseRoutes(
    rows.map((r) => ({
      ts: new Date(r.ts),
      hops: (Array.isArray(r.hops) ? r.hops : [])
        .filter((h): h is Record<string, unknown> => !!h && typeof h === 'object')
        .map((h) => ({
          hop: Number(h.hop),
          ip: typeof h.ip === 'string' ? h.ip : null,
          org: typeof h.org === 'string' ? h.org : null,
          asn: typeof h.asn === 'number' ? h.asn : null,
          rdns: typeof h.rdns === 'string' ? h.rdns : null,
        }))
        .filter((h) => Number.isFinite(h.hop)),
    })),
  );
}

/** Where the network of an agent is (see public agent health): "container" means its paths start at a container, not at the host. */
export async function agentNetwork(db: Db, agentId: string): Promise<string | null> {
  const { rows } = await db.query<{ n: string | null }>(
    `SELECT health->>'network' AS n FROM agents WHERE name = $1 LIMIT 1`,
    [agentId],
  );
  const n = rows[0]?.n;
  return n === 'host' || n === 'container' || n === 'container+host-trace' ? n : null;
}
