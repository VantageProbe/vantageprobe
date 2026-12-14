import type { Db } from './db';

/**
 * Which network is probably to blame when several of your own vantage points fail together. Each
 * failing agent's path to the target is a list of the
 * networks (ASNs) it crosses; the networks that every failing path crosses and no working path does
 * are the candidates. It is a verdict from your own
 * measurements, so it only exists when the check records paths (a traceroute check, or a web check
 * with the network path ticked) from at least two
 * failing agents, and it says how much it rests on.
 */
export interface Upstream {
  asn: number;
  org: string | null;
  kind: 'transit' | 'destination';
  confidence: 'likely' | 'possible';
  failingOn: number;
  failing: number; // failing paths that cross it, of the failing paths known
  healthyOn: number;
  healthy: number; // working paths that cross it, of the working paths known
  summary: string;
}

/** One agent's path: the networks in order, each once. */
export interface AgentPath {
  asns: number[];
  orgs: Map<number, string>;
}

const label = (asn: number, org: string | null) => `${org ? org + ' ' : ''}(AS${asn})`;

/**
 * The networks that explain a failure, or null when nothing distinguishes the failing paths from
 * the working ones.
 * With working paths to compare: a network on every failing path (80% when there are more than
 * four) and on none of the working ones is "likely";
 * of several, the one closest to the agents wins. With none to compare (everything fails): the
 * destination's own network when every failing path ends
 * in it, or else a network every path has to cross, as "possible".
 */
export function pickUpstream(failing: AgentPath[], healthy: AgentPath[]): Upstream | null {
  const nf = failing.length;
  if (nf < 2) return null;
  const need = nf <= 4 ? nf : Math.ceil(nf * 0.8);
  const count = new Map<number, number>();
  const pos = new Map<number, number>();
  const orgs = new Map<number, string>();
  for (const p of failing) {
    p.asns.forEach((a, i) => {
      count.set(a, (count.get(a) ?? 0) + 1);
      pos.set(a, (pos.get(a) ?? 0) + i / Math.max(1, p.asns.length - 1));
      const o = p.orgs.get(a);
      if (o && !orgs.has(a)) orgs.set(a, o);
    });
  }
  const common = [...count.entries()].filter(([, n]) => n >= need).map(([a]) => a);
  if (!common.length) return null;
  const onHealthy = (a: number) => healthy.filter((p) => p.asns.includes(a)).length;
  const make = (
    a: number,
    kind: Upstream['kind'],
    confidence: Upstream['confidence'],
    summary: (o: string) => string,
  ): Upstream => {
    const org = orgs.get(a) ?? null;
    const name = label(a, org);
    return {
      asn: a,
      org,
      kind,
      confidence,
      failingOn: count.get(a)!,
      failing: nf,
      healthyOn: onHealthy(a),
      healthy: healthy.length,
      summary: summary(name),
    };
  };

  if (healthy.length) {
    const only = common
      .filter((a) => onHealthy(a) === 0)
      .sort((a, b) => pos.get(a)! / count.get(a)! - pos.get(b)! / count.get(b)!);
    if (!only.length) return null;
    const a = only[0];
    const all = count.get(a) === nf ? `All ${nf}` : `${count.get(a)} of ${nf}`;
    const noun =
      healthy.length === 1
        ? 'the working path does not'
        : `none of the ${healthy.length} working paths do`;
    return make(a, 'transit', 'likely', (n) => `${all} failing paths cross ${n}; ${noun}`);
  }
  // nothing works: is the destination's own network the common point?
  const lastOf = failing.map((p) => p.asns[p.asns.length - 1]);
  if (lastOf.every((a) => a === lastOf[0]) && common.includes(lastOf[0]))
    return make(
      lastOf[0],
      'destination',
      'possible',
      (n) =>
        `All ${nf} failing paths end in ${n}, the destination's own network: the service or its provider is the likely cause`,
    );
  const everyPath = common
    .filter((a) => count.get(a) === nf)
    .sort((a, b) => pos.get(a)! - pos.get(b)!);
  if (!everyPath.length) return null;
  return make(
    everyPath[0],
    'transit',
    'possible',
    (n) =>
      `All ${nf} failing paths cross ${n}; no site reaches the target without it, so it may be the cause or only the way there`,
  );
}

/** The paths of a check's agents during an incident: for each agent, the networks on the path of its latest run in the window that recorded one. */
export async function loadPaths(
  db: Db,
  checkId: string,
  agentIds: string[],
  from: Date,
  to: Date | null,
): Promise<Map<string, AgentPath>> {
  const out = new Map<string, AgentPath>();
  if (!agentIds.length) return out;
  const runs = (
    await db.query(
      `SELECT DISTINCT ON (r.agent_uuid) r.agent_uuid, r.uid FROM runs r WHERE r.check_id = $1 AND r.agent_uuid = ANY($2) AND r.ts >= $3 AND r.ts <= COALESCE($4, now())
       AND EXISTS (SELECT 1 FROM hops h WHERE h.run_uid = r.uid) ORDER BY r.agent_uuid, r.ts DESC`,
      [checkId, agentIds, from, to],
    )
  ).rows;
  if (!runs.length) return out;
  const hops = (
    await db.query(
      `SELECT run_uid, asn, org FROM hops WHERE run_uid = ANY($1) AND asn IS NOT NULL AND org IS DISTINCT FROM 'private' ORDER BY run_uid, hop`,
      [runs.map((r) => r.uid)],
    )
  ).rows;
  const byRun = new Map<string, { asn: number; org: string | null }[]>();
  for (const h of hops) {
    const l = byRun.get(h.run_uid) ?? [];
    l.push({ asn: Number(h.asn), org: h.org });
    byRun.set(h.run_uid, l);
  }
  for (const r of runs) {
    const asns: number[] = [];
    const orgs = new Map<number, string>();
    for (const h of byRun.get(r.uid) ?? []) {
      if (asns[asns.length - 1] !== h.asn && !asns.includes(h.asn)) asns.push(h.asn);
      if (h.org && !orgs.has(h.asn)) orgs.set(h.asn, h.org);
    }
    if (asns.length) out.set(r.agent_uuid, { asns, orgs });
  }
  return out;
}
