import type { Db } from './db';
import { esc, raw, type Raw } from './views';

/** What public/chart.js needs to draw an interactive chart. */
export interface ChartSpec {
  unit: 'ms' | 'pct' | 'count' | 'score';
  label: string;
  height?: number;
  bin?: number; // seconds one point covers
  exact?: boolean; // every point is one run, an instant
  check?: string; // check id for the details link
  noLink?: boolean; // points open nothing (charts that are not about a check's runs, such as a device's memory)
  series: {
    id: string;
    label: string;
    color: string;
    width?: number;
    area?: boolean;
    /** Parts that add up to the whole (the phases of a request): drawn as layers on top of each other, under the whole's line. */
    stack?: boolean;
    points: [number, number | null, Record<string, unknown>?][];
  }[];
  /** Failed runs: one run (w 0) or a period (w ms) with how many of how many failed; v is what a single failed run measured, when it measured anything. */
  marks?: { t: number; w: number; n: number; of?: number; uid?: string; v?: number }[];
  bands?: Band[];
  /** the usual range of one line (its series id), in steps of [from, lo, hi], and the "slower than usual" limit per step */
  usual?: { series: string; pts: [number, number, number][]; alert?: number[]; basis: string };
  events?: ChartEvent[]; // moments something changed (e.g. the check's settings), drawn as dashed lines
}
export interface ChartEvent {
  t: number;
  label: string;
}
export interface Band {
  from: number;
  to: number;
  kind: 'alert' | 'maint';
  label: string;
  /** The agent whose run the alert is about. Absent for a maintenance window, and for a rule that counts several agents together (it is about the check). */
  agent?: string;
}

/** The interactive chart, with the static one inside as the fallback if scripts are off or fail. */
export const ichart = (spec: ChartSpec, fallback: Raw | string): Raw =>
  raw(
    `<div class="ichart" data-spec="${esc(JSON.stringify(spec))}">${typeof fallback === 'string' ? fallback : fallback.s}</div>`,
  );

const WEEK = 7 * 86400_000;

/**
 * Alert-firing periods and maintenance windows overlapping [from, to], for one check or (null) all
 * of them.
 * An alert is firing from its FIRING event until the matching RESOLVED one, or until now.
 */
export interface ChartLimit {
  value: number;
  label: string;
}

/** Where an alert rule would fire on a response-time chart: the "slower than" rules of this check, and the team-wide ones. */
export async function alertLimits(db: Db, orgId: string, checkId: string): Promise<ChartLimit[]> {
  const rows = (
    await db.query(
      `SELECT DISTINCT threshold::float8 AS v FROM alert_rules
        WHERE org_id = $1 AND enabled AND kind = 'duration_over_ms' AND (check_id = $2 OR check_id IS NULL) AND threshold > 0
        ORDER BY 1 LIMIT 3`,
      [orgId, checkId],
    )
  ).rows as { v: number }[];
  return rows.map((r) => ({ value: r.v, label: `Alert above ${fmtLimit(r.v)}` }));
}

const fmtLimit = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 100) / 10} s`;

export async function overlayBands(
  db: Db,
  orgId: string,
  checkId: string | null,
  from: Date,
  to: Date,
): Promise<Band[]> {
  const bands: Band[] = [];
  const slug = checkId
    ? ((await db.query('SELECT slug FROM checks WHERE id = $1 AND org_id = $2', [checkId, orgId]))
        .rows[0]?.slug as string | undefined)
    : undefined;
  if (checkId && !slug) return bands;

  const ev = (
    await db.query(
      `SELECT e.ts, e.rule_name, e.check_slug, e.agent_name, e.state, (r.min_agents IS NOT NULL) AS together
       FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id
     WHERE e.org_id = $1 AND e.ts >= $2 AND e.ts <= $3 AND e.state IN ('firing', 'ok') AND ($4::text IS NULL OR e.check_slug = $4) ORDER BY e.ts`,
      [orgId, new Date(from.getTime() - 14 * 86400_000), to, slug ?? null],
    )
  ).rows;
  const open = new Map<string, { at: number; rule: string; check: string; agent?: string }>();
  const nowMs = Math.min(to.getTime(), Date.now());
  for (const e of ev) {
    // a rule that counts several agents together is about the check; any other is about the agent whose runs it followed
    const agent = e.together ? undefined : (e.agent_name as string);
    const key = `${e.rule_name}|${e.check_slug}|${agent ?? ''}`,
      t = new Date(e.ts).getTime();
    if (e.state === 'firing') {
      if (!open.has(key)) open.set(key, { at: t, rule: e.rule_name, check: e.check_slug, agent });
    } else if (open.has(key)) {
      const o = open.get(key)!;
      open.delete(key);
      bands.push({
        from: o.at,
        to: t,
        kind: 'alert',
        label: slug ? o.rule : `${o.rule} (${o.check})`,
        ...(o.agent ? { agent: o.agent } : {}),
      });
    }
  }
  for (const o of open.values())
    bands.push({
      from: o.at,
      to: nowMs,
      kind: 'alert',
      label: slug ? o.rule : `${o.rule} (${o.check})`,
      ...(o.agent ? { agent: o.agent } : {}),
    });

  const w = (
    await db.query(
      `SELECT w.name, w.starts_at, w.ends_at, w.weekly FROM maintenance_windows w
     WHERE w.org_id = $1 AND ($2::uuid IS NULL OR w.check_id IS NULL OR w.check_id = $2)
       AND (w.weekly OR (w.starts_at < $4 AND w.ends_at > $3))`,
      [orgId, checkId, from, to],
    )
  ).rows;
  for (const m of w) {
    const s = new Date(m.starts_at).getTime(),
      e = new Date(m.ends_at).getTime();
    if (!m.weekly) {
      bands.push({ from: s, to: e, kind: 'maint', label: m.name });
      continue;
    }
    // a weekly window repeats every 7 days from its first start
    let k = Math.max(0, Math.floor((from.getTime() - e) / WEEK));
    for (; s + k * WEEK < to.getTime() && k < 200; k++) {
      if (e + k * WEEK > from.getTime())
        bands.push({
          from: s + k * WEEK,
          to: e + k * WEEK,
          kind: 'maint',
          label: `${m.name} (weekly)`,
        });
    }
  }
  return bands
    .filter((b) => b.to > from.getTime() && b.from < to.getTime())
    .sort((a, b) => a.from - b.from);
}

/** A y axis that reads well: the top and the grid lines fall on round steps (1, 2, 2.5 or 5 times a power of ten), two to four of them, so a label never says 12.5 or 38 when 10 and 40 would do. */
export function niceScale(max: number, floor = 10): { top: number; ticks: number[] } {
  const m = Math.max(Number.isFinite(max) ? max : 0, floor);
  const step = niceStepFor(m, false);
  const n = Math.max(1, Math.ceil(m / step - 1e-9));
  return { top: n * step, ticks: Array.from({ length: n + 1 }, (_, i) => i * step) };
}

/**
 * The round step (1, 2, 2.5 or 5 times a power of ten) whose axis ends lowest above m with three to five intervals, the
 * fewer intervals when two end at the same place: 410 gets 0–500 by 100 rather than 0–600 by 200. Whole steps only for counts.
 */
export function niceStepFor(m: number, whole: boolean): number {
  const k = Math.floor(Math.log10(m / 4));
  let best: { top: number; n: number; step: number } | null = null;
  for (const e of [k - 1, k, k + 1])
    for (const f of [1, 2, 2.5, 5]) {
      const step = f * 10 ** e;
      if (whole && (step < 1 || !Number.isInteger(step))) continue;
      const n = Math.ceil(m / step - 1e-9);
      if (n < 3 || n > 5) continue;
      const top = n * step;
      if (!best || top < best.top - 1e-9 || (Math.abs(top - best.top) < 1e-9 && n < best.n))
        best = { top, n, step };
    }
  if (best) return best.step;
  // too small for three whole steps (a count of 1 or 2): one step per unit
  return whole ? 1 : 10 ** Math.ceil(Math.log10(m));
}
