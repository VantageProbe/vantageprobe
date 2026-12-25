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

export interface HistRun {
  checkId: string;
  agentId: string;
  orgId: string;
  type: string;
  status: string;
  durationMs: number | null | undefined;
  steps?: Record<string, unknown>;
}

/**
 * Adds runs to the counters, in the caller's transaction. Runs of the same check and agent are added up first, so a counter is written
 * once however many of them there are, and the counters are written in one order everywhere, so two batches cannot wait for each other.
 */
export async function recordHist(
  client: Pick<PoolClient, 'query'>,
  runs: HistRun[],
): Promise<void> {
  const sums = new Map<
    string,
    {
      check_id: string;
      agent_uuid: string;
      org_id: string;
      measure: string;
      buckets: number[];
      n: number;
      sum_ms: number;
      failed: number;
    }
  >();
  for (const run of runs)
    for (const m of histMeasures(run.type, run.durationMs, run.steps)) {
      const key = `${run.checkId} ${run.agentId} ${m.measure}`;
      const failed = m.measure === 'total' && run.status !== 'passed' ? 1 : 0;
      const at = sums.get(key);
      if (!at)
        sums.set(key, {
          check_id: run.checkId,
          agent_uuid: run.agentId,
          org_id: run.orgId,
          measure: m.measure,
          buckets: bucketsFor(m.ms),
          n: 1,
          sum_ms: m.ms,
          failed,
        });
      else {
        bucketsFor(m.ms).forEach((b, i) => {
          at.buckets[i] += b;
        });
        at.n++;
        at.sum_ms += m.ms;
        at.failed += failed;
      }
    }
  if (!sums.size) return;
  await client.query(
    `INSERT INTO metric_hist AS h (check_id, agent_uuid, org_id, measure, buckets, n, sum_ms, failed)
       SELECT m.check_id, m.agent_uuid, m.org_id, m.measure, m.buckets, m.n, m.sum_ms, m.failed
         FROM jsonb_to_recordset($1::jsonb) AS m(check_id uuid, agent_uuid uuid, org_id uuid, measure text, buckets bigint[], n bigint, sum_ms float8, failed bigint)
        ORDER BY m.check_id, m.agent_uuid, m.measure
     ON CONFLICT (check_id, agent_uuid, measure) DO UPDATE SET
       buckets = ARRAY(SELECT a + b FROM unnest(h.buckets, EXCLUDED.buckets) AS t(a, b)),
       n = h.n + EXCLUDED.n, sum_ms = h.sum_ms + EXCLUDED.sum_ms, failed = h.failed + EXCLUDED.failed`,
    [JSON.stringify([...sums.values()])],
  );
}
