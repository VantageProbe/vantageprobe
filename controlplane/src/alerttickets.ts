import type { Db } from './db';
import { ALERT_PLACE } from './systemagent';

export interface AlertTicket {
  id: string;
  ref: string;
  url: string | null;
  created_by: string;
  created_at: Date;
}

/**
 * What was typed for a ticket: its number ("INC0012345"), or the address of its page. An address is kept as the link and its last part
 * becomes the number shown. Anything else is refused, so a link on the page is always an http(s) address.
 */
export function parseTicket(input: unknown): { ref: string; url: string | null } | string {
  const text = String(input ?? '').trim();
  if (!text) return 'Give the ticket number or its address.';
  if (/^https?:\/\//i.test(text)) {
    let u: URL;
    try {
      u = new URL(text);
    } catch {
      return 'That address is not valid.';
    }
    if (text.length > 500) return 'That address is too long.';
    const last =
      decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '') ||
      u.searchParams.get('id') ||
      u.hostname;
    return { ref: last.slice(0, 80), url: u.toString() };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[A-Za-z]+[-_ ]?\d/.test(text))
    return 'Use a ticket number or an http or https address.';
  if (text.length > 80) return 'A ticket number is at most 80 characters.';
  if (/[<>"']/.test(text) || [...text].some((ch) => ch.charCodeAt(0) < 32))
    return 'A ticket number cannot contain quotes, angle brackets or control characters.';
  return { ref: text, url: null };
}

/** Link a ticket to the alert as it is firing now. Nothing is linked to an alert that is not there or is another team's. */
export async function addTicket(
  db: Db,
  orgId: string,
  ruleId: string,
  checkId: string,
  agentId: string,
  input: unknown,
  who: string,
): Promise<AlertTicket | string | null> {
  const t = parseTicket(input);
  if (typeof t === 'string') return t;
  // the incident's start is read and compared inside the database: a JavaScript date would round it to the millisecond
  const dup = await db.query(
    `SELECT 1 FROM alert_tickets t JOIN alert_state s ON s.rule_id = t.rule_id AND s.check_id = t.check_id AND s.agent_id = t.agent_id AND s.since = t.since
     WHERE t.rule_id = $1 AND t.check_id = $2 AND t.agent_id = $3 AND lower(t.ref) = lower($4)`,
    [ruleId, checkId, agentId, t.ref],
  );
  if (dup.rowCount) return 'That ticket is already linked to this alert.';
  const row = (
    await db.query<AlertTicket>(
      `INSERT INTO alert_tickets (org_id, rule_id, check_id, agent_id, since, ref, url, created_by)
       SELECT $4, s.rule_id, s.check_id, s.agent_id, s.since, $5, $6, $7
       FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id
       WHERE s.rule_id = $1 AND s.check_id = $2 AND s.agent_id = $3 AND r.org_id = $4 AND c.org_id = $4
       RETURNING id, ref, url, created_by, created_at`,
      [ruleId, checkId, agentId, orgId, t.ref, t.url, who],
    )
  ).rows[0];
  if (!row) return null;
  await db.query(
    `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, org_id, rule_id, check_id, agent_id, detail)
     SELECT r.name, c.slug, a.name, 'ticket', $4, NULL, $5, $1, $2, $3, $6::jsonb
     FROM alert_rules r, checks c, agents a WHERE r.id = $1 AND c.id = $2 AND a.id = $3`,
    [
      ruleId,
      checkId,
      agentId,
      `Ticket ${t.ref} linked by ${who}`,
      orgId,
      JSON.stringify({ by: who, ref: t.ref, url: t.url }),
    ],
  );
  return row;
}

/** What the alerts say about one check: the rules that watch it, what is firing on it now, and its latest alert events. */
export async function alertsOfCheck(db: Db, orgId: string, checkId: string) {
  const [rules, firing, events, tickets] = await Promise.all([
    db.query(
      `SELECT r.id, r.name, r.kind, r.threshold, r.consecutive, r.min_agents, r.severity, r.enabled, r.error_contains, r.check_id, r.tag, r.check_type,
              (r.muted_until IS NOT NULL AND r.muted_until > now()) AS muted,
              (SELECT string_agg(x.name, ', ' ORDER BY x.name) FROM (SELECT ch.name FROM alert_channels ch WHERE ch.id = r.channel_id
                 UNION SELECT ch.name FROM alert_rule_channels rc JOIN alert_channels ch ON ch.id = rc.channel_id WHERE rc.rule_id = r.id) x) AS channels
       FROM alert_rules r JOIN checks c ON c.id = $2 AND c.org_id = $1
       WHERE r.org_id = $1 AND (r.check_id = c.id OR (r.check_id IS NULL AND (r.tag IS NULL OR r.tag = ANY(c.tags)) AND (r.check_type IS NULL OR r.check_type = c.type)))
       ORDER BY r.enabled DESC, r.name`,
      [orgId, checkId],
    ),
    db.query(
      `SELECT s.rule_id, s.check_id, s.agent_id, r.name AS rule, r.severity, r.kind, r.threshold::text AS threshold, s.since, s.reading, s.acked_by, s.acked_at, s.ack_note,
              ${ALERT_PLACE} AS agent
       FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id
       WHERE s.check_id = $2 AND s.state = 'firing' AND r.org_id = $1 ORDER BY (r.severity = 'critical') DESC, s.since`,
      [orgId, checkId],
    ),
    db.query(
      `SELECT * FROM alert_events WHERE org_id = $1 AND check_id = $2 ORDER BY ts DESC LIMIT 15`,
      [orgId, checkId],
    ),
    ticketsByAlert(db, orgId, { checkId }),
  ]);
  return {
    rules: rules.rows,
    firing: firing.rows.map((f) => ({
      ...f,
      tickets: tickets.get(`${f.rule_id}/${f.check_id}/${f.agent_id}`) ?? [],
    })),
    events: events.rows,
  };
}

export async function removeTicket(db: Db, orgId: string, id: string): Promise<boolean> {
  return !!(await db.query(`DELETE FROM alert_tickets WHERE id = $1 AND org_id = $2`, [id, orgId]))
    .rowCount;
}

/** The tickets of the alert as it is now (one incident), keyed "rule/check/agent". */
export async function ticketsByAlert(
  db: Db,
  orgId: string,
  where: { checkId?: string; ruleId?: string } = {},
): Promise<Map<string, (AlertTicket & { rule_id: string; check_id: string; agent_id: string })[]>> {
  const { rows } = await db.query(
    `SELECT t.id, t.ref, t.url, t.created_by, t.created_at, t.rule_id, t.check_id, t.agent_id
     FROM alert_tickets t JOIN alert_state s ON s.rule_id = t.rule_id AND s.check_id = t.check_id AND s.agent_id = t.agent_id AND s.since = t.since
     WHERE t.org_id = $1 AND ($2::uuid IS NULL OR t.check_id = $2) AND ($3::uuid IS NULL OR t.rule_id = $3)
     ORDER BY t.created_at`,
    [orgId, where.checkId ?? null, where.ruleId ?? null],
  );
  const m = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) {
    const k = `${r.rule_id}/${r.check_id}/${r.agent_id}`;
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  return m;
}
