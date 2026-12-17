import type { Db } from './db';
import type { Deps } from './ingest';
import { evaluateAlerts, type FetchLike } from './alerts';
import { evaluateSlos } from './slo';
import { outboundFetch } from './destinations';

export interface Waiting {
  uid: string;
  check_id: string;
  slug: string;
  agent_uuid: string;
  agent_id: string;
}

/** Does a passed result of this check have to wait for its pictures before anyone is told it passed? */
export const waitsForPictures = (job: { type: string; config: unknown }): boolean =>
  job.type === 'browser' && !!(job.config as Record<string, unknown> | null)?.visual;

/** Keep this result's alert and SLO evaluation until its pictures have been compared (or the wait runs out). */
export async function hold(db: Db, w: Waiting): Promise<void> {
  await db.query(
    `INSERT INTO pending_evals (uid, check_id, slug, agent_uuid, agent_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (uid) DO NOTHING`,
    [w.uid, w.check_id, w.slug, w.agent_uuid, w.agent_id],
  );
}

/** Take the wait for this run, once: whoever gets the row evaluates, so a run is never evaluated twice for it. */
export async function claim(db: Db, uid: string): Promise<Waiting | null> {
  return (
    (
      await db.query<Waiting>(
        `DELETE FROM pending_evals WHERE uid = $1 RETURNING uid, check_id, slug, agent_uuid, agent_id`,
        [uid],
      )
    ).rows[0] ?? null
  );
}

/** The alert rules and SLOs for a run, as they run at ingest. */
export async function evaluateRun(
  deps: Pick<Deps, 'db' | 'cfg' | 'fetch' | 'mail'>,
  w: Waiting,
): Promise<void> {
  try {
    await evaluateAlerts(
      deps.db,
      deps.cfg,
      {
        checkId: w.check_id,
        checkSlug: w.slug,
        agentId: w.agent_uuid,
        agentName: w.agent_id,
        runUid: w.uid,
      },
      deps.fetch as FetchLike | undefined,
      deps.mail,
    );
  } catch (e) {
    console.error('alert evaluation failed:', (e as Error).message);
  }
  try {
    await evaluateSlos(
      deps.db,
      deps.cfg,
      w.check_id,
      (deps.fetch ?? outboundFetch) as FetchLike,
      deps.mail,
    );
  } catch (e) {
    console.error('slo evaluation failed:', (e as Error).message);
  }
}

/** Evaluate the runs whose pictures never came. Returns how many. */
export async function pendingTick(deps: Deps): Promise<number> {
  const due = (
    await deps.db.query<Waiting>(
      `DELETE FROM pending_evals WHERE uid IN (SELECT uid FROM pending_evals WHERE due_at <= now() ORDER BY due_at LIMIT 100 FOR UPDATE SKIP LOCKED)
       RETURNING uid, check_id, slug, agent_uuid, agent_id`,
    )
  ).rows;
  for (const w of due) await evaluateRun(deps, w);
  return due.length;
}
