import type { Deps } from './ingest';
import { record, type Hb } from './heartbeat';

/** The suite name on the failed runs this sweep records, so they can be told apart from real results. */
export const SILENT_SUITE = 'agent-silent';
const FLOOR_SECONDS = 300;

/**
 * A check whose agents have all stopped reporting keeps its last result forever, so it reads as healthy while nothing is running.
 * This records one failed run per interval for such a check ("no agent has reported for N minutes"), so alert rules, the status board
 * and status pages see it. An agent counts as silent after three intervals of the check or five minutes, whichever is longer. Agents
 * that were never seen are left alone (a freshly created agent is not an outage). Returns how many checks got a run.
 */
export async function silentTick(deps: Deps): Promise<number> {
  const { db } = deps;
  const rows = (
    await db.query<Hb & { last: Date }>(
      `WITH pairs AS (
         SELECT check_id, agent_id FROM eligible_pairs
         UNION
         SELECT cs.check_id, a.id FROM check_sites cs JOIN checks c ON c.id = cs.check_id
           JOIN agents a ON a.site = cs.site AND a.enabled AND a.org_id = c.org_id
          WHERE NOT cs.every_agent AND c.enabled AND c.type <> 'heartbeat' AND (c.type <> 'browser' OR a.browser)
       )
       SELECT c.id, c.org_id, c.slug, c.name, c.enabled, c.interval_seconds, c.config, NULL::timestamptz AS hb_started_at, max(a.last_seen) AS last
         FROM pairs p JOIN checks c ON c.id = p.check_id JOIN agents a ON a.id = p.agent_id AND NOT a.system
        GROUP BY c.id
       HAVING bool_and(a.last_seen IS NOT NULL AND a.last_seen < now() - make_interval(secs => GREATEST($1::int, 3 * c.interval_seconds)))
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.check_id = c.id AND r.suite = $2
                           AND r.ts > now() - make_interval(secs => GREATEST(c.interval_seconds, 60)))`,
      [FLOOR_SECONDS, SILENT_SUITE],
    )
  ).rows;
  for (const c of rows) {
    const mins = Math.max(1, Math.round((Date.now() - new Date(c.last).getTime()) / 60000));
    await record(
      deps,
      c,
      'failed',
      `No agent has reported for ${mins < 120 ? `${mins} minutes` : `${Math.round(mins / 60)} hours`}, so this check is not running anywhere.`,
      null,
      SILENT_SUITE,
    );
  }
  return rows.length;
}
