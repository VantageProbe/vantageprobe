import type { Db } from './db';

/** The quick ranges a check page offers, the same as the buttons above its chart. */
export const WINDOW_RANGES: Record<string, number> = {
  '1h': 3600_000,
  '6h': 6 * 3600_000,
  '24h': 86400_000,
  '7d': 7 * 86400_000,
  '30d': 30 * 86400_000,
};

/** The period a check page is about: a quick range ending now, or a stretch picked on the overview strip. */
export interface CheckWindow {
  from: Date;
  to: Date;
  /** The quick range, when it is one ("24h"); null for a picked stretch. */
  range: string | null;
  /** How the numbers above the chart name the period: "last 24 h", or "in the period shown". */
  label: string;
}

const LABEL: Record<string, string> = {
  '1h': 'last hour',
  '6h': 'last 6 h',
  '24h': 'last 24 h',
  '7d': 'last 7 days',
  '30d': 'last 30 days',
};

/**
 * The window a check page was asked for: `range=7d`, or `from` and `to` in milliseconds (a stretch picked on the strip, at most a year and
 * not in the future). Anything else is the last 24 hours, the page's usual view.
 */
export function parseWindow(q: Record<string, unknown>, now = Date.now()): CheckWindow {
  const range = String(q.range ?? '');
  if (WINDOW_RANGES[range])
    return {
      from: new Date(now - WINDOW_RANGES[range]),
      to: new Date(now),
      range,
      label: LABEL[range],
    };
  const a = Number(q.from),
    b = Math.min(Number(q.to), now);
  if (Number.isFinite(a) && Number.isFinite(b) && b - a >= 60_000 && b - a <= 366 * 86400_000)
    return { from: new Date(a), to: new Date(b), range: null, label: 'in the period shown' };
  return {
    from: new Date(now - WINDOW_RANGES['24h']),
    to: new Date(now),
    range: '24h',
    label: LABEL['24h'],
  };
}

/** The headline numbers of a check over its window, by the rule every other number follows: runs started by hand and runs in maintenance are left out. */
export interface WindowStats {
  /** Runs that count. */
  runs: number;
  passed: number;
  /** Passed only after a retry. */
  flaky: number;
  /** Passed runs with a time: what the median and 95th percentile come from. */
  timed: number;
  p50: number | null;
  p95: number | null;
}

export async function windowStats(
  db: Db,
  orgId: string,
  checkId: string,
  w: CheckWindow,
): Promise<WindowStats> {
  const r = (
    await db.query<{
      runs: number;
      passed: number;
      flaky: number;
      timed: number;
      p50: number | null;
      p95: number | null;
    }>(
      `SELECT count(*)::int AS runs, count(*) FILTER (WHERE status = 'passed')::int AS passed,
              count(*) FILTER (WHERE status = 'passed' AND retry > 0)::int AS flaky,
              count(duration_ms) FILTER (WHERE status = 'passed')::int AS timed,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p95
         FROM runs WHERE check_id = $1 AND org_id = $2 AND ts >= $3 AND ts <= $4
          AND NOT COALESCE(maintenance, false) AND NOT COALESCE(manual, false)`,
      [checkId, orgId, w.from, w.to],
    )
  ).rows[0];
  return {
    runs: r.runs,
    passed: r.passed,
    flaky: r.flaky,
    timed: r.timed,
    p50: r.p50 === null ? null : Number(r.p50),
    p95: r.p95 === null ? null : Number(r.p95),
  };
}
