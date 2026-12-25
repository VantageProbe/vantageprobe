import { judge, type Subject } from './alertjudge';
import type { Sender } from './alertoutbox';
import type { Db } from './db';

/**
 * Has the alert rules look at stored runs, and sees to it that they do. A run that cannot be looked at now waits in pending_evals: because
 * its pictures are still to be compared with their baselines (`held`: a changed picture turns a pass into a failure, so until then it counts
 * for nothing), or because the database was too busy.
 */

/** A run whose alert rules are to be looked at. */
export interface Judged extends Subject {
  uid: string;
}

/** Tries before a run is given up on. The rules look at the newest results, so it only matters until the check's next one. */
const MAX_TRIES = 10;

/** Does a passed result of this check have to wait for its pictures before anyone is told it passed? */
export const waitsForPictures = (job: { type: string; config: unknown }): boolean =>
  job.type === 'browser' && !!(job.config as Record<string, unknown> | null)?.visual;

/** Looks at the alert rules for runs of one team that have been stored, now or as soon as that is possible. */
export async function evaluate(s: Sender, org: string, runs: Judged[]): Promise<void> {
  const missed = [...(await judge(s, org, runs))];
  if (!missed.length) return;
  await s.db.query(
    `INSERT INTO pending_evals (uid, check_id, agent_uuid, due_at, held)
     SELECT w.uid, c.id, w.agent_id, now() + interval '1 minute', false
       FROM unnest($1::text[], $2::uuid[], $3::uuid[]) AS w(uid, check_id, agent_id) JOIN checks c ON c.id = w.check_id
     ON CONFLICT (uid) DO NOTHING`,
    [missed.map((r) => r.uid), missed.map((r) => r.checkId), missed.map((r) => r.agentId)],
  );
}

const forget = (db: Db, uids: string[]) =>
  db.query('DELETE FROM pending_evals WHERE uid = ANY($1::text[])', [uids]);

/** The pictures of a run have been compared, so it counts now: as failed when `failure` says that one of them changed too much. */
export async function picturesCompared(
  s: Sender,
  org: string,
  uid: string,
  failure: string | null,
): Promise<void> {
  const { rows } = await s.db.query<Judged>(
    `WITH failed AS (
       UPDATE runs SET status = 'failed', error = $2 WHERE uid = $1 AND status = 'passed' AND $2::text IS NOT NULL RETURNING uid, check_id, agent_uuid
     ), freed AS (
       UPDATE pending_evals SET held = false, due_at = now() + interval '1 minute' WHERE uid = $1 RETURNING uid, check_id, agent_uuid
     )
     SELECT uid, check_id AS "checkId", agent_uuid AS "agentId" FROM failed WHERE check_id IS NOT NULL
      UNION SELECT uid, check_id, agent_uuid FROM freed`,
    [uid, failure],
  );
  const missed = await judge(s, org, rows);
  if (rows.length && !missed.size) await forget(s.db, [uid]);
}

/** Looks at the runs that have waited long enough: their pictures never came, or the database has had time to recover. Returns how many. */
export async function pendingTick(s: Sender): Promise<number> {
  const { rows } = await s.db.query<Judged & { org: string; tries: number }>(
    `UPDATE pending_evals p SET due_at = now() + interval '2 minutes', tries = p.tries + 1, held = false
       FROM checks c
      WHERE c.id = p.check_id AND p.uid IN (SELECT uid FROM pending_evals WHERE due_at <= now() ORDER BY due_at LIMIT 500 FOR UPDATE SKIP LOCKED)
     RETURNING p.uid, p.check_id AS "checkId", p.agent_uuid AS "agentId", p.tries, c.org_id AS org`,
  );
  await Promise.all(
    [...new Set(rows.map((r) => r.org))].map(async (org) => {
      const runs = rows.filter((r) => r.org === org);
      const missed = await judge(s, org, runs);
      const done = runs.filter((r) => !missed.has(r) || r.tries >= MAX_TRIES);
      const lost = done.filter((r) => missed.has(r)).length;
      if (lost) console.error(`the alert rules of ${lost} run(s) were never looked at`);
      await forget(
        s.db,
        done.map((r) => r.uid),
      );
    }),
  );
  return rows.length;
}
