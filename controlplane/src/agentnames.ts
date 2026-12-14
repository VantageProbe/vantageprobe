import type { Db } from './db';

export const AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/;

/** A server's name as an agent name: letters, digits, dot, dash and underscore, starting with a letter or digit. */
export function nameFromHost(host: string): string {
  const s = host
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 56);
  return s || 'agent';
}

/** That name, or the first of name-2, name-3... that no other agent has (agent names are unique). */
export async function freeName(db: Db, base: string, exceptId: string | null): Promise<string> {
  for (let i = 1; i < 100; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    const taken = await db.query(
      'SELECT 1 FROM agents WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)',
      [candidate, exceptId],
    );
    if (!taken.rowCount) return candidate;
  }
  return `${base}-${Date.now() % 100000}`;
}

/** Renames an agent and the name and site its past results carry, so one agent stays one line on every chart. */
export async function renameAgent(
  db: Db,
  orgId: string,
  id: string,
  name: string,
  site: string,
): Promise<{ name: string; site: string; renamed: boolean } | null> {
  const cur = (
    await db.query('SELECT name, site FROM agents WHERE id = $1 AND org_id = $2', [id, orgId])
  ).rows[0];
  if (!cur) return null;
  if (cur.name !== name || cur.site !== site) {
    await db.query('UPDATE agents SET name = $2, site = $3, name_auto = false WHERE id = $1', [
      id,
      name,
      site,
    ]);
    await db.query(
      'UPDATE runs SET agent_id = $2, agent_site = $3 WHERE agent_uuid = $1 AND (agent_id IS DISTINCT FROM $2 OR agent_site IS DISTINCT FROM $3)',
      [id, name, site],
    );
  } else await db.query('UPDATE agents SET name_auto = false WHERE id = $1', [id]);
  return { name, site, renamed: cur.name !== name };
}
