import { createHash } from 'node:crypto';

export interface Hop {
  hop: number;
  ip: string | null; // null = no reply
  loss_pct: number;
  sent?: number;
  last_ms?: number;
  avg_ms?: number;
  best_ms?: number;
  worst_ms?: number;
  stdev_ms?: number;
  jitter_ms?: number;
  jitter_max_ms?: number;
  asn?: number | null;
  org?: string | null;
  rdns?: string | null;
  country?: string | null;
  alts?: HopAlt[];
}

/** Another router that answered at the same hop number on a different flow. */
export interface HopAlt {
  ip: string;
  flows: number;
  loss_pct: number;
  avg_ms: number;
  asn?: number | null;
  org?: string | null;
  rdns?: string | null;
  country?: string | null;
}

/** One distinct route found by probing several flows; `ips` has one entry per hop number of the main trace. */
export interface FlowPath {
  flows: number;
  ips: (string | null)[];
  reached: boolean;
  loss_pct: number;
  avg_ms: number;
}
export interface MultiPath {
  flows: number;
  failed: number;
  paths: FlowPath[];
  diverged: boolean;
  broken: number;
}

export type Verdict = 'ok' | 'ignored' | 'problem';

export interface PathAnalysis {
  verdicts: Verdict[]; // same order as hops
  destLossPct: number;
  reached: boolean;
  problemHop: number | null; // hop number
  failed: boolean;
  summary: string;
}

/**
 * Loss on an intermediate router is usually ICMP rate limiting: the router answers probes
 * addressed to itself slowly, but forwards traffic fine. Real loss shows up at a hop AND
 * keeps showing at every later hop that answers. We only call a hop a problem in that case.
 */
export function analyzePath(hops: Hop[], threshold = 20): PathAnalysis {
  const n = hops.length;
  const verdicts: Verdict[] = hops.map(() => 'ok');
  if (n === 0) {
    return {
      verdicts,
      destLossPct: 100,
      reached: false,
      problemHop: null,
      failed: true,
      summary: 'no hops returned',
    };
  }
  const last = hops[n - 1];
  const reached = last.ip !== null && last.loss_pct < 100;
  const destLossPct = last.loss_pct;
  const persistFloor = threshold * 0.5;

  let problemIdx: number | null = null;
  // Loss on a router counts only when the destination shows it too. A destination that never answered says nothing either way, so loss on the
  // routers before it cannot be told from rate limiting.
  const destinationAnswered = last.ip !== null;
  for (let i = 0; i < n; i++) {
    if (hops[i].ip === null || hops[i].loss_pct < threshold) continue;
    if (!destinationAnswered) {
      verdicts[i] = 'ignored';
      continue;
    }
    const later = hops.slice(i + 1).filter((h) => h.ip !== null);
    const persists = later.every((h) => h.loss_pct >= persistFloor);
    if (persists) {
      if (problemIdx === null) problemIdx = i;
      verdicts[i] = 'problem';
    } else {
      verdicts[i] = 'ignored';
    }
  }

  const failed = !reached || destLossPct >= threshold;
  let summary: string;
  if (!reached) summary = 'destination not reached';
  else if (destLossPct >= threshold) {
    summary =
      problemIdx !== null
        ? `${destLossPct.toFixed(0)}% loss at the destination, starting at hop ${hops[problemIdx].hop}`
        : `${destLossPct.toFixed(0)}% loss at the destination`;
  } else if (verdicts.includes('ignored')) {
    summary = 'loss on intermediate hops only (ICMP rate limiting); destination is healthy';
  } else summary = 'path healthy';

  return {
    verdicts,
    destLossPct,
    reached,
    problemHop: problemIdx !== null ? hops[problemIdx].hop : failed && reached ? last.hop : null,
    failed,
    summary,
  };
}

/** Stable signature of the AS-level path, so ECMP noise inside one network doesn't look like a change. */
export function pathSignature(hops: Hop[]): string {
  const seq: string[] = [];
  for (const h of hops) {
    if (h.ip === null) continue;
    const token = h.asn ? `AS${h.asn}` : h.org === 'private' ? '' : h.ip;
    if (token && seq[seq.length - 1] !== token) seq.push(token);
  }
  return createHash('sha1').update(seq.join('>')).digest('hex').slice(0, 16);
}

const MAX_FLOWS = 16;
/** A packet cannot pass more routers than its time-to-live counts. */
const MAX_HOPS = 255;
const finite = (v: unknown, lo: number, hi: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
};

/** A host name an agent looked up for a private address: a short DNS-looking string, or undefined. */
export function cleanName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const n = raw.trim().replace(/\.$/, '');
  return n.length > 0 && n.length <= 253 && /^[A-Za-z0-9._-]+$/.test(n) ? n : undefined;
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const int = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Math.round(n);
};

/** The hops of a trace as an agent reported them. What is no hop is left out; a hop without a number has the one of its place in the list. */
export function parseHops(raw: unknown): Hop[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_HOPS).flatMap((v: unknown, i) => {
    if (!v || typeof v !== 'object') return [];
    const h = v as Record<string, unknown>;
    return [
      {
        hop: int(h.hop) ?? i + 1,
        ip: typeof h.ip === 'string' && h.ip !== '' && h.ip !== '???' ? h.ip : null,
        loss_pct: num(h.loss_pct) ?? 0,
        sent: int(h.sent),
        last_ms: num(h.last_ms),
        avg_ms: num(h.avg_ms),
        best_ms: num(h.best_ms),
        worst_ms: num(h.worst_ms),
        stdev_ms: num(h.stdev_ms),
        jitter_ms: num(h.jitter_ms),
        jitter_max_ms: num(h.jitter_max_ms),
        rdns: cleanName(h.rdns) ?? null, // only kept for private addresses
        alts: parseAlts(h.alts),
      },
    ];
  });
}

/** Alternatives for one hop as an agent reported them, cleaned: strings are addresses, counts and numbers are bounded, at most MAX_FLOWS. */
export function parseAlts(raw: unknown): HopAlt[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HopAlt[] = [];
  for (const a of raw.slice(0, MAX_FLOWS)) {
    const r = a as Record<string, unknown>;
    if (!r || typeof r.ip !== 'string' || !r.ip || r.ip.length > 64) continue;
    out.push({
      ip: r.ip,
      flows: Math.round(finite(r.flows, 1, MAX_FLOWS)),
      loss_pct: finite(r.loss_pct, 0, 100),
      avg_ms: finite(r.avg_ms, 0, 600000),
      rdns: cleanName(r.rdns) ?? null,
    });
  }
  return out.length > 1 ? out : undefined; // one router is no alternative
}

/** The summary of a multi-flow trace as an agent reported it, or undefined when it is missing or makes no sense. */
export function parseMultipath(raw: unknown): MultiPath | undefined {
  const r = raw as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== 'object' || !Array.isArray(r.paths)) return undefined;
  const paths: FlowPath[] = [];
  for (const p of r.paths.slice(0, MAX_FLOWS)) {
    const q = p as Record<string, unknown>;
    if (!q || !Array.isArray(q.ips)) continue;
    paths.push({
      flows: Math.round(finite(q.flows, 1, MAX_FLOWS)),
      ips: q.ips.slice(0, 64).map((i) => (typeof i === 'string' && i && i.length <= 64 ? i : null)),
      reached: q.reached === true,
      loss_pct: finite(q.loss_pct, 0, 100),
      avg_ms: finite(q.avg_ms, 0, 600000),
    });
  }
  if (!paths.length) return undefined;
  const flows = paths.reduce((n, p) => n + p.flows, 0);
  const reachedAny = paths.some((p) => p.reached);
  return {
    flows,
    failed: Math.round(finite(r.failed, 0, MAX_FLOWS)),
    paths,
    diverged: paths.length > 1,
    broken: reachedAny ? paths.filter((p) => !p.reached).reduce((n, p) => n + p.flows, 0) : 0,
  };
}

export interface BranchAnalysis {
  broken: number;
  flows: number;
  leaveHop: number | null;
  via: string | null;
  summary: string | null;
}

/**
 * Whether the routes that do not reach the destination have something in common. `leaveHop` is the
 * first hop number at which they pass through a
 * router none of the working routes use, and `via` that router. Recomputed here from the routes,
 * not taken from the agent's word.
 */
export function analyzeBranches(
  mp: MultiPath | undefined,
  hops: { hop: number }[],
): BranchAnalysis {
  const none = { broken: 0, flows: mp?.flows ?? 0, leaveHop: null, via: null, summary: null };
  if (!mp || mp.broken === 0) return none;
  const good = mp.paths.filter((p) => p.reached),
    bad = mp.paths.filter((p) => !p.reached);
  const sorted = [...hops].sort((a, b) => a.hop - b.hop);
  let leave: number | null = null;
  let via: string | null = null;
  for (let i = 0; i < sorted.length && leave === null; i++) {
    const used = new Set(good.map((p) => p.ips[i]).filter(Boolean));
    const here = bad.map((p) => p.ips[i]).find((ip) => ip && !used.has(ip));
    if (here) {
      leave = sorted[i].hop;
      via = here;
    }
  }
  const noun = mp.broken === 1 ? 'path does' : 'paths do';
  const where =
    leave !== null && via ? ` They leave the working paths at hop ${leave}, through ${via}.` : '';
  return {
    broken: mp.broken,
    flows: mp.flows,
    leaveHop: leave,
    via,
    summary: `${mp.broken} of ${mp.flows} ${noun} not reach the destination.${where}`,
  };
}

/** Largest packet that crossed the path unfragmented, as an agent measured it. `silent`: a larger packet was dropped with no reply saying so. */
export interface PathMtu {
  bytes: number | null;
  probes: number;
  silent: boolean;
  hint?: number;
  error?: string;
}

export function parseMtu(raw: unknown): PathMtu | undefined {
  const r = raw as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== 'object') return undefined;
  const bytes = Number(r.bytes);
  const error = typeof r.error === 'string' && r.error ? r.error.slice(0, 300) : undefined;
  const ok = Number.isInteger(bytes) && bytes >= 68 && bytes <= 65535;
  if (!ok && !error) return undefined;
  const hint = Number(r.hint);
  return {
    bytes: ok ? bytes : null,
    probes: Math.round(finite(r.probes, 0, 100)),
    silent: ok && r.silent === true,
    ...(Number.isInteger(hint) && hint >= 68 && hint <= 65535 ? { hint } : {}),
    ...(error ? { error } : {}),
  };
}
