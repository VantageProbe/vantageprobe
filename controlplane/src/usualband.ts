/**
 * The usual range of a check's run time from one place, drawn behind its line on the chart: for each hour of the day, the median of the runs
 * that passed in the 14 days before the period and two robust standard deviations either side of it (1.4826 × the median absolute
 * deviation), the same statistics the "slower than usual" alert uses. An hour of the day with too few runs of its own takes the whole
 * fortnight's. Nothing until there are 30 runs to learn from.
 */
import type { Db } from './db';

export interface UsualBand {
  /** the line it belongs to (a series id of the chart) */
  series: string;
  /** steps: from this moment on, the usual range is [lo, hi] */
  pts: [number, number, number][];
  /** where the "slower than usual" alert would fire, per step, when a rule covers the check */
  alert?: number[];
  basis: string;
}

const SIGMA = 1.4826;
const HOUR = 3600_000;
/** runs an hour of the day needs before it has a range of its own */
const PER_HOUR = 10;

interface Stat {
  med: number;
  mad: number;
  n: number;
}

export function rangeOf(s: Stat): [number, number] {
  const sd = SIGMA * s.mad;
  // a check that is very steady still gets a band one can see: at least 15% of its median either side
  const hi = Math.max(s.med + 2 * sd, s.med * 1.15, s.med + 5);
  const lo = Math.max(0, Math.min(s.med - 2 * sd, s.med * 0.85));
  return [Math.round(lo), Math.round(hi)];
}

/** The limit of the "slower than usual" rule (alerts.ts anomalyLimit), for the same statistics. */
const anomalyAt = (s: Stat, k: number) =>
  Math.max(s.med + k * SIGMA * s.mad, s.med * 1.3, s.med + 50);

export async function usualBand(
  db: Db,
  orgId: string,
  checkId: string,
  agent: string,
  series: string,
  from: Date,
  to: Date,
): Promise<UsualBand | null> {
  // learnt from the fortnight before the period, so a slow stretch in the period is measured against what came before it; a check too new
  // for that learns from the fortnight up to the end of the period instead
  for (const until of [from, to]) {
    const band = await bandUntil(db, orgId, checkId, agent, series, from, to, until);
    if (band) return band;
  }
  return null;
}

async function bandUntil(
  db: Db,
  orgId: string,
  checkId: string,
  agent: string,
  series: string,
  from: Date,
  to: Date,
  until: Date,
): Promise<UsualBand | null> {
  const { rows } = await db.query<{ hr: number; med: number; mad: number; n: number }>(
    `WITH h AS (
       SELECT extract(hour FROM ts AT TIME ZONE 'UTC')::int AS hr, duration_ms::float8 AS d FROM runs
        WHERE check_id = $1 AND org_id = $2 AND agent_id = $3 AND status = 'passed' AND duration_ms IS NOT NULL
          AND NOT COALESCE(maintenance, false) AND NOT COALESCE(manual, false)
          AND ts >= $4::timestamptz - interval '14 days' AND ts < $4),
     m AS (SELECT hr, percentile_cont(0.5) WITHIN GROUP (ORDER BY d) AS med, count(*)::int AS n FROM h GROUP BY hr
           UNION ALL SELECT -1, percentile_cont(0.5) WITHIN GROUP (ORDER BY d), count(*)::int FROM h)
     SELECT m.hr, m.med, m.n,
            (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(h.d - m.med)) FROM h WHERE m.hr = -1 OR h.hr = m.hr) AS mad
       FROM m`,
    [checkId, orgId, agent, until],
  );
  const all = rows.find((r) => r.hr === -1);
  if (!all || all.n < 30 || all.med === null) return null;
  const stat = (r: { med: number; mad: number; n: number }): Stat => ({
    med: Number(r.med),
    mad: Number(r.mad ?? 0),
    n: r.n,
  });
  const whole = stat(all);
  const byHour = new Map(
    rows.filter((r) => r.hr >= 0 && r.n >= PER_HOUR).map((r) => [r.hr, stat(r)]),
  );
  const rule = (
    await db.query<{ k: number }>(
      `SELECT COALESCE(NULLIF(threshold, 0), 4)::float8 AS k FROM alert_rules
        WHERE org_id = $1 AND enabled AND kind = 'duration_anomaly' AND (check_id = $2 OR check_id IS NULL)
        ORDER BY threshold LIMIT 1`,
      [orgId, checkId],
    )
  ).rows[0];
  const pts: UsualBand['pts'] = [];
  const alert: number[] = [];
  // one step per hour; a long period draws one step per hour of the day it crosses, which is still at most a few thousand points for 90 days
  const span = to.getTime() - from.getTime();
  const step = span > 31 * 86400_000 ? 6 * HOUR : HOUR;
  for (let t = Math.floor(from.getTime() / step) * step; t < to.getTime(); t += step) {
    const s = byHour.get(new Date(t).getUTCHours()) ?? whole;
    const [lo, hi] = rangeOf(s);
    pts.push([Math.max(t, from.getTime()), lo, hi]);
    if (rule) alert.push(Math.round(anomalyAt(s, Number(rule.k))));
  }
  return {
    series,
    pts,
    ...(rule ? { alert } : {}),
    basis: `${byHour.size ? 'each hour of the day, ' : ''}${until === from ? 'the 14 days before this period' : 'the last 14 days'}`,
  };
}
