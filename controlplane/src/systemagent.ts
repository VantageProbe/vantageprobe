import { createHash, randomBytes } from 'node:crypto';
import type { Db } from './db';

/**
 * SQL: where an alert is firing, as people read it: `a` is its agent and `c` its check. The hidden agent stands for the check as a whole.
 */
export const ALERT_PLACE = `(CASE WHEN NOT a.system THEN a.name WHEN c.type = 'heartbeat' THEN 'heartbeat' ELSE 'several locations' END)`;

/** The hidden agent of a team: it owns what no real agent does, the results of heartbeats and the alerts that belong to a check as a whole. */
export async function systemAgent(
  db: Pick<Db, 'query'>,
  orgId: string,
): Promise<{ id: string; name: string }> {
  const have = (await db.query('SELECT id, name FROM agents WHERE org_id = $1 AND system', [orgId]))
    .rows[0];
  if (have) return have;
  const slug =
    (await db.query('SELECT slug FROM orgs WHERE id = $1', [orgId])).rows[0]?.slug ??
    orgId.slice(0, 8);
  const name = `heartbeat@${slug}`;
  const r = await db.query(
    `INSERT INTO agents (name, site, token_hash, enabled, system, org_id) VALUES ($1, '', $2, false, true, $3) ON CONFLICT (name) DO UPDATE SET system = true RETURNING id, name`,
    [name, createHash('sha256').update(randomBytes(32)).digest('hex'), orgId],
  );
  return r.rows[0];
}
