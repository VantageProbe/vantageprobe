import type { Db } from './db';

/** SQL predicate: the window row `w` covers "now" (one-off, or weekly repeat). */
export const ACTIVE_NOW = `(
  (NOT w.weekly AND now() >= w.starts_at AND now() < w.ends_at) OR
  (w.weekly AND now() >= w.starts_at AND
   mod(extract(epoch FROM now() - w.starts_at)::numeric, 604800) < extract(epoch FROM w.ends_at - w.starts_at)))`;

export async function activeWindow(
  db: Db,
  checkId: string,
  agentId: string | null,
): Promise<{ id: string; name: string } | null> {
  const { rows } = await db.query(
    `SELECT w.id, w.name FROM maintenance_windows w
     WHERE w.org_id = (SELECT org_id FROM checks WHERE id = $1) AND (w.check_id IS NULL OR w.check_id = $1) AND (w.agent_id IS NULL OR w.agent_id = $2::uuid) AND ${ACTIVE_NOW}
     ORDER BY w.ends_at LIMIT 1`,
    [checkId, agentId],
  );
  return rows[0] ?? null;
}
