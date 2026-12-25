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

/** A planned window: one-off, or repeating every seven days from its first start. No check or no agent means all of them. */
export interface MaintenanceWindow {
  check_id: string | null;
  agent_id: string | null;
  starts_at: Date;
  ends_at: Date;
  weekly: boolean;
}

/** The team's windows that can cover any moment from `from` to `to`: read once, then matched against many runs with `inWindow`. */
export async function windowsBetween(
  db: Pick<Db, 'query'>,
  orgId: string,
  from: Date,
  to: Date,
): Promise<MaintenanceWindow[]> {
  const { rows } = await db.query<MaintenanceWindow>(
    `SELECT check_id, agent_id, starts_at, ends_at, weekly FROM maintenance_windows
      WHERE org_id = $1 AND starts_at <= $3 AND (weekly OR ends_at > $2)`,
    [orgId, from, to],
  );
  return rows;
}

const WEEK_MS = 7 * 86_400_000;

/** Did a window for this check on this agent cover any moment from `from` to `to`? (A null agent: only windows for every agent count.) */
export function inWindow(
  windows: MaintenanceWindow[],
  checkId: string,
  agentId: string | null,
  from: Date,
  to: Date = from,
): boolean {
  return windows.some((w) => {
    if (w.check_id !== null && w.check_id !== checkId) return false;
    if (w.agent_id !== null && w.agent_id !== agentId) return false;
    const first = w.starts_at.getTime();
    const length = w.ends_at.getTime() - first;
    if (!w.weekly) return first <= to.getTime() && first + length > from.getTime();
    // the repeat that began last before `from`, or the one after it
    const k = Math.max(0, Math.floor((from.getTime() - first) / WEEK_MS));
    return [k, k + 1].some((i) => {
      const at = first + i * WEEK_MS;
      return at <= to.getTime() && at + length > from.getTime();
    });
  });
}
