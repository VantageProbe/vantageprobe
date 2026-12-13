import type { Db } from './db';
import { putFrame } from './framestore';

/** The steps of a live run as the agent reported them, made safe to keep and show (null when there are none to keep). */
export function cleanLiveSteps(list: unknown): string | null {
  return Array.isArray(list) && list.length <= 200
    ? JSON.stringify(
        list.map((raw) => {
          const x = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
          const state = x.state === 'running' || x.state === 'failed' ? x.state : 'done';
          const of = Math.round(Number(x.of));
          return {
            step: String(x.step ?? '').slice(0, 120),
            state,
            ms: Math.max(0, Math.round(Number(x.ms) || 0)),
            // why the step failed (the agent keeps it to one line without credentials) and how many steps the check has
            ...(state === 'failed' && typeof x.error === 'string' && x.error
              ? { error: x.error.slice(0, 300) }
              : {}),
            ...(of > 0 && of <= 1000 ? { of } : {}),
            ...(x.prep === true ? { prep: true } : {}),
          };
        }),
      )
    : null;
}

/**
 * Keeps what an agent sent about a run someone is watching: the steps (in job_live) and the newest picture (in live_frames,
 * see framestore.ts). Only a run this agent holds, and only while it is an on-demand run or someone has its page open.
 * Returns false when the run is not one of those.
 */
export async function storeLive(
  db: Db,
  agentId: string,
  jobId: number,
  steps: string | null,
  frame: Buffer | null,
): Promise<boolean> {
  const own = (
    await db.query(
      `SELECT c.org_id FROM jobs j JOIN checks c ON c.id = j.check_id WHERE j.id = $1 AND j.agent_id = $2 AND j.status = 'leased'
         AND (j.manual OR j.watched_at > now() - interval '30 seconds')`,
      [jobId, agentId],
    )
  ).rows[0] as { org_id: string } | undefined;
  if (!own) return false;
  if (steps !== null || frame !== null)
    await db.query(
      `INSERT INTO job_live (job_id, org_id, steps) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (job_id) DO UPDATE SET updated_at = now(), steps = COALESCE($3::jsonb, job_live.steps)`,
      [jobId, own.org_id, steps],
    );
  if (frame) await putFrame(db, `job:${jobId}`, own.org_id, frame);
  return true;
}
