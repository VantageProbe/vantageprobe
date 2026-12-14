// Release gate: did a change (a deploy, a configuration change) make the checks it affects worse?
//
// Runs in a window before the change are compared with runs after it, check by check, on the agents that ran on both sides:
// - failures: Fisher's exact test (one-sided: more failures after), and at least 2 points more of the runs failing;
// - time: each passed run's duration divided by its agent's median before the change (so agents of different speed, and a different
//   mix of agents, do not count as a change), then a Mann-Whitney U test (one-sided: slower after), a median at least 20% slower and
//   at least 50 ms slower.
// The p-values of every check are corrected together (Holm), so watching forty checks does not turn chance into a failed release.
// The gate fails as soon as a regression is clear; it passes only once the window after the change is over.
import type { Db } from './db';

export interface GateOptions {
  /** Minutes before the change to compare with. */
  beforeMin: number;
  /** Minutes after the change to watch before passing. */
  afterMin: number;
  /** Runs needed on each side for a check to be judged. */
  minRuns: number;
  /** The chance of a false alarm across all the checks of the gate. */
  alpha: number;
}
export const GATE_DEFAULTS: GateOptions = { beforeMin: 60, afterMin: 30, minRuns: 5, alpha: 0.05 };

export type CheckVerdict = 'regressed' | 'improved' | 'unchanged' | 'waiting' | 'too_few_runs';
export interface Side {
  runs: number;
  failed: number;
  medianMs: number | null;
  p95Ms: number | null;
}
export interface GateCheck {
  id: string;
  name: string;
  slug: string;
  agents: number;
  before: Side;
  after: Side;
  failureP: number | null;
  timeP: number | null;
  /** The after/before ratio of the median, each agent measured against itself. */
  timeRatio: number | null;
  verdict: CheckVerdict;
  reasons: string[];
}
export type GateStatus = 'pass' | 'fail' | 'pending' | 'inconclusive';
export interface Gate {
  status: GateStatus;
  summary: string;
  change: { id: string; ts: string; title: string; kind: string };
  window: { from: string; at: string; until: string; complete: boolean; options: GateOptions };
  checks: GateCheck[];
}

// ---- statistics ----

/** ln Γ(x), Lanczos (g = 7, n = 9), accurate to about 15 digits for x > 0. */
export function lnGamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1;
  let a = c[0];
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}
const lnChoose = (n: number, k: number) => lnGamma(n + 1) - lnGamma(k + 1) - lnGamma(n - k + 1);

/**
 * Fisher's exact test, one-sided: the chance of at least `failedAfter` failures among the runs after, if failures were spread at
 * random over all the runs (hypergeometric upper tail).
 */
export function fisherGreater(
  failedBefore: number,
  runsBefore: number,
  failedAfter: number,
  runsAfter: number,
): number {
  const N = runsBefore + runsAfter;
  const K = failedBefore + failedAfter;
  const n = runsAfter;
  const hi = Math.min(K, n);
  const denom = lnChoose(N, n);
  let p = 0;
  for (let x = failedAfter; x <= hi; x++)
    p += Math.exp(lnChoose(K, x) + lnChoose(N - K, n - x) - denom);
  return Math.min(1, p);
}

/** Standard normal CDF (Abramowitz and Stegun 7.1.26 erf, error below 1.5e-7). */
export function phi(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y =
    1 -
    t *
      (0.254829592 +
        t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
      Math.exp(-x * x);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/**
 * Mann-Whitney U, one-sided, normal approximation with tie and continuity corrections: the chance that `after` looks at least this
 * much larger than `before` if both came from the same distribution. `smaller` asks the other way.
 */
export function mannWhitney(before: number[], after: number[], smaller = false): number {
  const n1 = before.length;
  const n2 = after.length;
  if (!n1 || !n2) return 1;
  const all = [...before.map((v) => ({ v, a: false })), ...after.map((v) => ({ v, a: true }))].sort(
    (x, y) => x.v - y.v,
  );
  const n = all.length;
  let rankAfter = 0;
  let tie = 0;
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && all[j + 1].v === all[i].v) j++;
    const rank = (i + j + 2) / 2;
    const t = j - i + 1;
    if (t > 1) tie += t ** 3 - t;
    for (let k = i; k <= j; k++) if (all[k].a) rankAfter += rank;
    i = j + 1;
  }
  const u = rankAfter - (n2 * (n2 + 1)) / 2;
  const mean = (n1 * n2) / 2;
  const sd = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tie / (n * (n - 1))));
  if (sd === 0) return 1;
  return smaller ? phi((u - mean + 0.5) / sd) : 1 - phi((u - mean - 0.5) / sd);
}

/** Holm's step-down correction: each p-value made safe to compare with the family's alpha. */
export function holm(ps: number[]): number[] {
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const out = new Array<number>(ps.length);
  let running = 0;
  order.forEach(({ p, i }, k) => {
    running = Math.max(running, Math.min(1, (ps.length - k) * p));
    out[i] = running;
  });
  return out;
}

const quantile = (xs: number[], q: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (pos - lo);
};
const fmtMs = (n: number | null) =>
  n === null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '–');
export const fmtP = (p: number | null) =>
  p === null ? '–' : p < 0.001 ? 'p < 0.001' : `p = ${p.toFixed(3)}`;

// ---- the gate ----

interface RunRow {
  check_id: string;
  name: string;
  slug: string;
  agent_id: string;
  after: boolean;
  status: string;
  duration_ms: number | null;
}

/** The scope of a change: the check, group or tag it names, or every check of the team. Same rule as the change markers. */
const SCOPE = `(e.check_id IS NULL AND e.group_name IS NULL AND e.tag IS NULL OR e.check_id = c.id OR e.group_name = c.group_name OR e.tag = ANY(c.tags))`;

export async function releaseGate(
  db: Db,
  orgId: string,
  changeId: string,
  opts: Partial<GateOptions> = {},
  now = new Date(),
): Promise<Gate | null> {
  const o: GateOptions = { ...GATE_DEFAULTS, ...opts };
  const e = (
    await db.query(`SELECT id, ts, title, kind FROM change_events WHERE id = $1 AND org_id = $2`, [
      changeId,
      orgId,
    ])
  ).rows[0] as { id: string; ts: Date; title: string; kind: string } | undefined;
  if (!e) return null;
  const at = new Date(e.ts);
  const from = new Date(at.getTime() - o.beforeMin * 60_000);
  const end = new Date(at.getTime() + o.afterMin * 60_000);
  const until = end < now ? end : now;
  const complete = now >= end;
  const rows = (
    await db.query(
      `SELECT c.id AS check_id, c.name, c.slug, r.agent_id, r.ts >= $3 AS after, r.status, r.duration_ms
         FROM change_events e JOIN checks c ON c.org_id = e.org_id AND ${SCOPE}
         JOIN runs r ON r.check_id = c.id AND r.ts >= $4 AND r.ts < $5
          AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false)
        WHERE e.id = $1 AND e.org_id = $2
        ORDER BY c.name LIMIT 200000`,
      [changeId, orgId, at, from, until],
    )
  ).rows as RunRow[];

  const byCheck = new Map<string, RunRow[]>();
  for (const r of rows) {
    const l = byCheck.get(r.check_id) ?? [];
    l.push(r);
    byCheck.set(r.check_id, l);
  }
  interface Work {
    check: GateCheck;
    pf: number | null;
    pt: number | null;
    failJump: boolean;
    slowEnough: boolean;
    pfBetter: number | null;
    ptBetter: number | null;
    fastEnough: boolean;
    fewerFails: boolean;
  }
  const work: Work[] = [];
  for (const [id, list] of byCheck) {
    // Only agents that ran on both sides: a new agent after the change is not the change.
    const sides = new Map<string, { b: number; a: number }>();
    for (const r of list) {
      const s = sides.get(r.agent_id) ?? { b: 0, a: 0 };
      if (r.after) s.a++;
      else s.b++;
      sides.set(r.agent_id, s);
    }
    const agents = new Set([...sides].filter(([, s]) => s.a > 0 && s.b > 0).map(([a]) => a));
    const runs = list.filter((r) => agents.has(r.agent_id));
    const before = runs.filter((r) => !r.after);
    const after = runs.filter((r) => r.after);
    const okMs = (rs: RunRow[]) =>
      rs
        .filter((r) => r.status === 'passed' && r.duration_ms !== null)
        .map((r) => Number(r.duration_ms));
    const side = (rs: RunRow[]): Side => ({
      runs: rs.length,
      failed: rs.filter((r) => r.status !== 'passed').length,
      medianMs: quantile(okMs(rs), 0.5),
      p95Ms: quantile(okMs(rs), 0.95),
    });
    const check: GateCheck = {
      id,
      name: list[0].name,
      slug: list[0].slug,
      agents: agents.size,
      before: side(before),
      after: side(after),
      failureP: null,
      timeP: null,
      timeRatio: null,
      verdict: complete ? 'too_few_runs' : 'waiting',
      reasons: [],
    };
    const w: Work = {
      check,
      pf: null,
      pt: null,
      failJump: false,
      slowEnough: false,
      pfBetter: null,
      ptBetter: null,
      fastEnough: false,
      fewerFails: false,
    };
    work.push(w);
    if (before.length < o.minRuns || after.length < o.minRuns) {
      check.reasons.push(
        `${before.length} run${before.length === 1 ? '' : 's'} before and ${after.length} after on the same agents; ${o.minRuns} on each side are needed.`,
      );
      continue;
    }
    const b = check.before;
    const a = check.after;
    w.pf = fisherGreater(b.failed, b.runs, a.failed, a.runs);
    w.pfBetter = fisherGreater(a.failed, a.runs, b.failed, b.runs);
    w.failJump = a.failed / a.runs - b.failed / b.runs >= 0.02;
    w.fewerFails = b.failed / b.runs - a.failed / a.runs >= 0.02;
    // Time: each run against its own agent's median before the change.
    const base = new Map<string, number>();
    for (const ag of agents) {
      const m = quantile(okMs(before.filter((r) => r.agent_id === ag)), 0.5);
      if (m !== null && m > 0) base.set(ag, m);
    }
    const ratios = (rs: RunRow[]) =>
      rs
        .filter((r) => r.status === 'passed' && r.duration_ms !== null && base.has(r.agent_id))
        .map((r) => Number(r.duration_ms) / (base.get(r.agent_id) as number));
    const rb = ratios(before);
    const ra = ratios(after);
    if (rb.length >= o.minRuns && ra.length >= o.minRuns) {
      const mb = quantile(rb, 0.5) as number;
      const ma = quantile(ra, 0.5) as number;
      check.timeRatio = mb > 0 ? ma / mb : null;
      const typical = quantile([...base.values()], 0.5) ?? 0;
      w.pt = mannWhitney(rb, ra);
      w.ptBetter = mannWhitney(rb, ra, true);
      w.slowEnough =
        check.timeRatio !== null && check.timeRatio >= 1.2 && (ma - mb) * typical >= 50;
      w.fastEnough =
        check.timeRatio !== null && check.timeRatio <= 1 / 1.2 && (mb - ma) * typical >= 50;
    }
  }

  // Holm across every test of the gate, worse and better asked separately.
  const worse: Array<{ w: Work; k: 'f' | 't'; p: number }> = [];
  const better: Array<{ w: Work; k: 'f' | 't'; p: number }> = [];
  for (const w of work) {
    if (w.pf !== null) worse.push({ w, k: 'f', p: w.pf });
    if (w.pt !== null) worse.push({ w, k: 't', p: w.pt });
    if (w.pfBetter !== null) better.push({ w, k: 'f', p: w.pfBetter });
    if (w.ptBetter !== null) better.push({ w, k: 't', p: w.ptBetter });
  }
  holm(worse.map((x) => x.p)).forEach((p, i) => {
    const { w, k } = worse[i];
    if (k === 'f') w.check.failureP = p;
    else w.check.timeP = p;
  });
  const betterAdj = new Map<Work, { f?: number; t?: number }>();
  holm(better.map((x) => x.p)).forEach((p, i) => {
    const m = betterAdj.get(better[i].w) ?? {};
    m[better[i].k] = p;
    betterAdj.set(better[i].w, m);
  });

  for (const w of work) {
    const c = w.check;
    if (w.pf === null) continue;
    const failWorse = c.failureP !== null && c.failureP < o.alpha && w.failJump;
    const timeWorse = c.timeP !== null && c.timeP < o.alpha && w.slowEnough;
    const bAdj = betterAdj.get(w) ?? {};
    const failBetter = bAdj.f !== undefined && bAdj.f < o.alpha && w.fewerFails;
    const timeBetter = bAdj.t !== undefined && bAdj.t < o.alpha && w.fastEnough;
    const b = c.before;
    const a = c.after;
    if (failWorse)
      c.reasons.push(
        `More runs failed: ${b.failed} of ${b.runs} before (${pct(b.failed, b.runs)}), ${a.failed} of ${a.runs} after (${pct(a.failed, a.runs)}); ${fmtP(c.failureP)}.`,
      );
    if (timeWorse && c.timeRatio !== null)
      c.reasons.push(
        `Slower: the median run took ${Math.round((c.timeRatio - 1) * 100)}% longer on the same agents (${fmtMs(b.medianMs)} → ${fmtMs(a.medianMs)}); ${fmtP(c.timeP)}.`,
      );
    if (failWorse || timeWorse) c.verdict = 'regressed';
    else if (failBetter || timeBetter) {
      c.verdict = 'improved';
      if (failBetter)
        c.reasons.push(
          `Fewer runs failed: ${pct(b.failed, b.runs)} before, ${pct(a.failed, a.runs)} after.`,
        );
      if (timeBetter && c.timeRatio !== null)
        c.reasons.push(
          `Faster: the median run took ${Math.round((1 - c.timeRatio) * 100)}% less time (${fmtMs(b.medianMs)} → ${fmtMs(a.medianMs)}).`,
        );
    } else {
      c.verdict = complete ? 'unchanged' : 'waiting';
      c.reasons.push(
        `${pct(b.failed, b.runs)} → ${pct(a.failed, a.runs)} of runs failed, median ${fmtMs(b.medianMs)} → ${fmtMs(a.medianMs)}: no change beyond chance${complete ? '' : ' so far'}.`,
      );
    }
  }

  const checks = work
    .map((w) => w.check)
    .sort((x, y) => rank(x.verdict) - rank(y.verdict) || x.name.localeCompare(y.name));
  const regressed = checks.filter((c) => c.verdict === 'regressed');
  const judged = checks.filter((c) => c.verdict === 'unchanged' || c.verdict === 'improved');
  let status: GateStatus;
  let summary: string;
  if (regressed.length) {
    status = 'fail';
    summary = `${regressed.length} check${regressed.length === 1 ? '' : 's'} got worse after the change: ${regressed.map((c) => c.name).join(', ')}.`;
  } else if (!complete) {
    status = 'pending';
    const left = Math.ceil((end.getTime() - now.getTime()) / 60_000);
    summary = `Watching: no regression so far. It can pass in ${left} min, once ${o.afterMin} min after the change have been seen.`;
  } else if (!judged.length) {
    status = 'inconclusive';
    summary = checks.length
      ? `Too few runs to judge: each check needs ${o.minRuns} runs on each side of the change, on the same agents.`
      : 'No check this change affects ran around it.';
  } else {
    status = 'pass';
    summary = `No check got worse: ${judged.length} compared${checks.length > judged.length ? `, ${checks.length - judged.length} with too few runs` : ''}.`;
  }
  return {
    status,
    summary,
    change: { id: e.id, ts: at.toISOString(), title: e.title, kind: e.kind },
    window: {
      from: from.toISOString(),
      at: at.toISOString(),
      until: until.toISOString(),
      complete,
      options: o,
    },
    checks,
  };
}

const rank = (v: CheckVerdict) =>
  ['regressed', 'waiting', 'improved', 'unchanged', 'too_few_runs'].indexOf(v);

/** Reads the gate's options from a query (`before`, `after` in minutes, `min_runs`), within sensible bounds. */
export function gateOptions(q: Record<string, unknown>): Partial<GateOptions> {
  const n = (v: unknown, lo: number, hi: number) => {
    const x = Number(v);
    return v === undefined || v === '' || !Number.isFinite(x)
      ? undefined
      : Math.min(hi, Math.max(lo, Math.round(x)));
  };
  const out: Partial<GateOptions> = {};
  const b = n(q.before, 10, 1440);
  const a = n(q.after, 5, 1440);
  const m = n(q.min_runs, 3, 500);
  if (b !== undefined) out.beforeMin = b;
  if (a !== undefined) out.afterMin = a;
  if (m !== undefined) out.minRuns = m;
  return out;
}
