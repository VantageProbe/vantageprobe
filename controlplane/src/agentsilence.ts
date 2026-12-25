import type { Sender } from './alertoutbox';
import { SILENT_SUITE } from './alertrules';
import { record } from './heartbeat';

const FLOOR_SECONDS = 300;

/**
 * A check whose agents have all stopped reporting keeps its last result forever, so it reads as healthy while nothing is running.
 * This records one failed run per interval for such a check ("no agent has reported for N minutes"), so alert rules, the status board
 * and status pages see it. An agent counts as silent after three intervals of the check or five minutes, whichever is longer. Agents
 * that were never seen are left alone (a freshly created agent is not an outage). Returns how many checks got a run.
 */
export async function silentTick(s: Sender): Promise<number> {
  const { rows } = await s.db.query<{ check: string; org: string; quiet: number }>(
    `WITH pairs AS (
       SELECT check_id, agent_id FROM eligible_pairs
       UNION
       SELECT cs.check_id, a.id FROM check_sites cs JOIN checks c ON c.id = cs.check_id
         JOIN agents a ON a.site = cs.site AND a.enabled AND a.org_id = c.org_id
        WHERE NOT cs.every_agent AND c.enabled AND c.type <> 'heartbeat' AND (c.type <> 'browser' OR a.browser)
     )
     SELECT c.id AS "check", c.org_id AS org, extract(epoch FROM now() - max(a.last_seen))::int AS quiet
       FROM pairs p JOIN checks c ON c.id = p.check_id JOIN agents a ON a.id = p.agent_id AND NOT a.system
      GROUP BY c.id
     HAVING bool_and(a.last_seen IS NOT NULL AND a.last_seen < now() - make_interval(secs => GREATEST($1::int, 3 * c.interval_seconds)))
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.check_id = c.id AND r.suite = $2
                         AND r.ts > now() - make_interval(secs => GREATEST(c.interval_seconds, 60)))`,
    [FLOOR_SECONDS, SILENT_SUITE],
  );
  if (!rows.length) return 0;
  await record(
    s,
    rows.map((c) => {
      const mins = Math.max(1, Math.round(c.quiet / 60));
      return {
        ...c,
        status: 'failed',
        error: `No agent has reported for ${mins < 120 ? `${mins} minutes` : `${Math.round(mins / 60)} hours`}, so this check is not running anywhere.`,
        durationMs: null,
      };
    }),
    SILENT_SUITE,
  );
  return rows.length;
}
