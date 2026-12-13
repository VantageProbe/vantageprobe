import type { Db } from './db';
import { webExperience, type Score } from './experience';
import type { PagePerfRow, RunRow } from './dbtypes';

/** The experience score of a stored run: its own numbers plus the usual duration of this check on this agent, from recent passing runs. */
export async function scoreOf(
  db: Db,
  run: RunRow,
  perf: PagePerfRow[] = [],
): Promise<Score | null> {
  if (!run || run.manual) return null;
  let baseline: number | null = null;
  if (run.check_id && run.agent_uuid) {
    const b = await db.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS med, count(*)::int AS n
         FROM (SELECT duration_ms FROM runs WHERE check_id = $1 AND agent_uuid = $2 AND status = 'passed' AND NOT manual AND duration_ms IS NOT NULL AND ts < $3
               ORDER BY ts DESC LIMIT 50) x`,
      [run.check_id, run.agent_uuid, run.ts],
    );
    if (b.rows[0] && b.rows[0].n >= 5) baseline = Number(b.rows[0].med);
  }
  const vitals: Record<string, number> = { ...(run.extra?.data?.vitals ?? {}) };
  for (const p of perf)
    for (const [k, v] of Object.entries({ lcp_ms: p.lcp_ms, cls: p.cls, inp_ms: p.inp_ms }))
      if (v !== null && v !== undefined && (vitals[k] === undefined || Number(v) > vitals[k]))
        vitals[k] = Number(v);
  const browser = run.suite === 'browser';
  return webExperience({
    status: run.status,
    duration_ms: run.duration_ms ?? null,
    baseline_ms: baseline,
    vitals,
    network: browser
      ? {
          failed: run.failed_requests ?? 0,
          http_errors: run.http_errors ?? 0,
          console_errors: run.console_errors ?? 0,
          page_errors: run.page_errors ?? 0,
        }
      : null,
  });
}
