import type { Db } from './db';

/** Where a check stands right now, for the checks list as a status board. */
export type BoardStateName = 'failing' | 'partial' | 'passing' | 'paused' | 'maintenance' | 'none';

export interface BoardState {
  state: BoardStateName;
  /** Places (agents) whose latest scheduled run failed, and places that ran it lately. */
  failing: number;
  places: number;
  /** Names of the failing places, at most three. */
  where: string[];
  /** When the current run of failures began (the first failure after the last pass), across the failing places. */
  since: string | null;
  /** When the next scheduled run is due; null when nothing is scheduled. */
  next_due: string | null;
  /** Scheduled runs going right now. */
  running: number;
  /** The scheduled runs going now, so the list can open them. */
  running_jobs: number[];
}

/** The order problems come in: what needs a person first. */
export const BOARD_ORDER: Record<BoardStateName, number> = {
  failing: 0,
  partial: 1,
  none: 2,
  passing: 3,
  maintenance: 4,
  paused: 5,
};

interface CheckBasics {
  id: string;
  enabled: boolean;
  in_maintenance?: boolean | null;
  last_status?: string | null;
}

/**
 * The board state of every check of a team. A place counts while its latest scheduled run is recent (within three intervals,
 * at least an hour), so an agent that was removed or has been off for a day does not keep a check red.
 */
export async function checkBoard(
  db: Db,
  org: string,
  checks: CheckBasics[],
): Promise<Map<string, BoardState>> {
  const [latest, since, due, sites, running] = await Promise.all([
    db.query<{ check_id: string; places: number; failing: number; where: string[] | null }>(
      `SELECT rl.check_id, count(*)::int AS places,
              count(*) FILTER (WHERE rl.status = 'failed' AND NOT rl.maintenance)::int AS failing,
              (array_agg(rl.agent_name ORDER BY rl.agent_name) FILTER (WHERE rl.status = 'failed' AND NOT rl.maintenance))[1:3] AS where
         FROM run_latest rl JOIN checks c ON c.id = rl.check_id
        WHERE rl.org_id = $1 AND rl.ts > now() - GREATEST(make_interval(secs => c.interval_seconds * 3), interval '1 hour')
        GROUP BY rl.check_id`,
      [org],
    ),
    // for each failing place: the first failure after its last pass (looking back a week at most)
    db.query<{ check_id: string; since: Date }>(
      `SELECT rl.check_id, min(f.since) AS since
         FROM run_latest rl JOIN checks c ON c.id = rl.check_id
         CROSS JOIN LATERAL (
           SELECT min(r.ts) AS since FROM runs r
            WHERE r.check_id = rl.check_id AND r.agent_uuid = rl.agent_uuid AND NOT r.manual AND r.status = 'failed'
              AND r.ts > COALESCE((SELECT max(p.ts) FROM runs p
                                    WHERE p.check_id = rl.check_id AND p.agent_uuid = rl.agent_uuid AND NOT p.manual
                                      AND p.status = 'passed' AND p.ts > now() - interval '7 days'),
                                  now() - interval '7 days')) f
        WHERE rl.org_id = $1 AND rl.status = 'failed' AND NOT rl.maintenance
          AND rl.ts > now() - GREATEST(make_interval(secs => c.interval_seconds * 3), interval '1 hour')
        GROUP BY rl.check_id`,
      [org],
    ),
    db.query<{ check_id: string; due: Date }>(
      `SELECT e.check_id, min(GREATEST(COALESCE(pl.next_due, now()), now())) AS due
         FROM eligible_pairs e JOIN checks c ON c.id = e.check_id
         LEFT JOIN pair_last pl ON pl.check_id = e.check_id AND pl.agent_id = e.agent_id
        WHERE c.org_id = $1 AND c.enabled AND c.type <> 'heartbeat'
        GROUP BY e.check_id`,
      [org],
    ),
    db.query<{ check_id: string; due: Date }>(
      `SELECT cs.check_id, min(GREATEST(cs.next_due, now())) AS due
         FROM check_sites cs JOIN checks c ON c.id = cs.check_id
        WHERE c.org_id = $1 AND c.enabled AND c.type <> 'heartbeat' AND NOT cs.every_agent
        GROUP BY cs.check_id`,
      [org],
    ),
    db.query<{ check_id: string; n: number; ids: string[] }>(
      `SELECT j.check_id, count(*)::int AS n, (array_agg(j.id ORDER BY j.id))[1:20] AS ids FROM jobs j JOIN checks c ON c.id = j.check_id
        WHERE c.org_id = $1 AND NOT j.manual AND j.status = 'leased' GROUP BY j.check_id`,
      [org],
    ),
  ]);
  const byLatest = new Map(latest.rows.map((r) => [r.check_id, r]));
  const bySince = new Map(since.rows.map((r) => [r.check_id, new Date(r.since).toISOString()]));
  const byDue = new Map<string, number>();
  for (const r of [...due.rows, ...sites.rows]) {
    const t = new Date(r.due).getTime();
    const was = byDue.get(r.check_id);
    if (was === undefined || t < was) byDue.set(r.check_id, t);
  }
  const byRunning = new Map(running.rows.map((r) => [r.check_id, r]));
  const out = new Map<string, BoardState>();
  for (const c of checks) {
    const l = byLatest.get(c.id);
    const places = l?.places ?? 0;
    const failing = l?.failing ?? 0;
    let state: BoardStateName;
    if (!c.enabled) state = 'paused';
    else if (c.in_maintenance) state = 'maintenance';
    else if (places && failing === places) state = 'failing';
    else if (failing) state = 'partial';
    else if (places) state = 'passing';
    // a check whose runs carry no agent (a heartbeat) still has a latest result
    else if (c.last_status === 'failed') state = 'failing';
    else if (c.last_status) state = 'passing';
    else state = 'none';
    const dueAt = byDue.get(c.id);
    out.set(c.id, {
      state,
      failing,
      places,
      where: l?.where ?? [],
      since: failing ? (bySince.get(c.id) ?? null) : null,
      next_due: c.enabled && dueAt !== undefined ? new Date(dueAt).toISOString() : null,
      running: byRunning.get(c.id)?.n ?? 0,
      running_jobs: (byRunning.get(c.id)?.ids ?? []).map(Number),
    });
  }
  return out;
}
