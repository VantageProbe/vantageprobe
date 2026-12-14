import type { Db } from './db';

/** The palette an agent's colour comes from: the chart's series colours, so a line, its failure marks, its alert strip and its dot on the page match. */
export const AGENT_COLORS = [
  'var(--s1)',
  'var(--s2)',
  'var(--s3)',
  'var(--s4)',
  'var(--s5)',
  'var(--s6)',
];

/**
 * One colour for each agent that has run a check, the same on every page and in every window. The colour follows the agent's age (the
 * oldest takes the first), not who happens to appear in the window being drawn, so a window with only one of two agents does not repaint it
 * and a new agent does not take another's colour. More than six agents share the palette round again.
 */
export async function agentColors(
  db: Db,
  orgId: string,
  checkId: string,
): Promise<Map<string, string>> {
  const rows = (
    await db.query(
      `SELECT l.agent_name AS name FROM run_latest l LEFT JOIN agents a ON a.id = l.agent_uuid
        WHERE l.check_id = $1 AND l.org_id = $2
        ORDER BY a.created_at NULLS LAST, l.agent_name`,
      [checkId, orgId],
    )
  ).rows as { name: string }[];
  return new Map(rows.map((r, i) => [r.name, AGENT_COLORS[i % AGENT_COLORS.length]]));
}
