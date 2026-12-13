import type { PoolClient } from 'pg';
import { KNOWN_STAGES, SEQUENTIAL_TYPES, normalizeSteps } from './stepphases';

/**
 * Run-time histograms for Prometheus, counted as results arrive (see migration 096). One row per check, agent and measure:
 * `total` for the whole run, and each standard phase (DNS, connect, TLS, wait, download...) of checks whose phases follow one
 * another. A browser test's own step names are left out: they are free text, and a label must not grow without bound.
 */

/** Upper bounds of the buckets, in milliseconds: 5 ms to 2 minutes, close to Prometheus' own defaults stretched for page loads. */
export const METRIC_BOUNDS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000,
] as const;

/** The bucket counts (not cumulative) for one value. */
export const bucketsFor = (ms: number): number[] =>
  METRIC_BOUNDS_MS.map((b, i) => (ms <= b && (i === 0 || ms > METRIC_BOUNDS_MS[i - 1]) ? 1 : 0));

/** Cumulative counts as Prometheus wants them, with +Inf = n. */
export function cumulative(buckets: readonly (number | string)[], n: number): number[] {
  let acc = 0;
  const out = METRIC_BOUNDS_MS.map((_, i) => (acc += Number(buckets[i] ?? 0)));
  out.push(n);
  return out;
}

/** The measures one run adds to: its total and its standard phases. */
export function histMeasures(
  type: string,
  durationMs: number | null | undefined,
  steps: Record<string, unknown> | undefined,
): Array<{ measure: string; ms: number }> {
  const out: Array<{ measure: string; ms: number }> = [];
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0)
    out.push({ measure: 'total', ms: durationMs });
  if (SEQUENTIAL_TYPES.has(type)) {
    const rows = Object.entries(steps ?? {})
      .map(([step, ms]) => ({ step, ms: Number(ms) }))
      .filter((r) => Number.isFinite(r.ms) && r.ms >= 0);
    for (const s of normalizeSteps(rows))
      if (KNOWN_STAGES.has(s.step)) out.push({ measure: s.step, ms: s.ms });
  }
  return out;
}

/** Adds one run to the counters, in the caller's transaction. */
export async function recordHist(
  client: Pick<PoolClient, 'query'>,
  run: {
    checkId: string;
    agentId: string;
    orgId: string;
    type: string;
    status: string;
    durationMs: number | null | undefined;
    steps?: Record<string, unknown>;
  },
): Promise<void> {
  const ms = histMeasures(run.type, run.durationMs, run.steps);
  if (!ms.length) return;
  const failed = run.status === 'passed' ? 0 : 1;
  await client.query(
    `INSERT INTO metric_hist AS h (check_id, agent_uuid, org_id, measure, buckets, n, sum_ms, failed)
       SELECT $1, $2, $3, m.measure, m.buckets, 1, m.ms, CASE WHEN m.measure = 'total' THEN $4::bigint ELSE 0 END
         FROM jsonb_to_recordset($5::jsonb) AS m(measure text, ms float8, buckets bigint[])
     ON CONFLICT (check_id, agent_uuid, measure) DO UPDATE SET
       buckets = ARRAY(SELECT a + b FROM unnest(h.buckets, EXCLUDED.buckets) AS t(a, b)),
       n = h.n + 1, sum_ms = h.sum_ms + EXCLUDED.sum_ms, failed = h.failed + EXCLUDED.failed`,
    [
      run.checkId,
      run.agentId,
      run.orgId,
      failed,
      JSON.stringify(ms.map((m) => ({ measure: m.measure, ms: m.ms, buckets: bucketsFor(m.ms) }))),
    ],
  );
}
