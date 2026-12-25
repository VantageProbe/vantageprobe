import { endAlerts } from './alertjudge';
import { alertKey, announce, holdRules, type AlertKey } from './alertevents';
import { COVERS, PER_CHECK, RUNS } from './alertrules';
import { inTransaction, type Db } from './db';

/**
 * What people do to alerts and rules: take an alert on, mute a rule, delete it. The rest of alerting has files of its own: what a rule says
 * (alertrules.ts), when it starts and ends an alert (alertjudge.ts), telling people (alerttell.ts, alerttext.ts), sending (alertoutbox.ts)
 * and speaking up again (alertremind.ts).
 */

/** Someone has seen it: stop reminders for this firing alert. Returns false if it is not firing (or does not exist in this team). */
export async function acknowledge(
  db: Db,
  orgId: string,
  ruleId: string,
  checkId: string,
  agentId: string,
  who: string,
  note = '',
): Promise<boolean> {
  const text = note.trim().slice(0, 500);
  const r = await db.query(
    `UPDATE alert_state s SET acked_by = $5, acked_at = now(), ack_note = $6 FROM alert_rules r, checks c, agents a
     WHERE s.rule_id = $1 AND s.check_id = $2 AND s.agent_id = $3 AND s.state = 'firing' AND s.acked_at IS NULL
       AND r.id = s.rule_id AND r.org_id = $4 AND c.id = s.check_id AND c.org_id = $4 AND a.id = s.agent_id
     RETURNING r.name AS rule, c.slug AS check, c.name AS check_name, CASE WHEN a.system THEN '' ELSE a.name END AS agent`,
    [ruleId, checkId, agentId, orgId, who, text || null],
  );
  if (!r.rowCount) return false;
  const x = r.rows[0];
  await db.query(
    `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, org_id, rule_id, check_id, agent_id, detail) VALUES ($1,$2,$3,'ack',$4,NULL,$5,$6,$7,$8,$9)`,
    [
      x.rule,
      x.check,
      x.agent,
      `[ACKNOWLEDGED] ${x.rule}: ${x.check_name}${x.agent ? ` from ${x.agent}` : ''} acknowledged by ${who}${text ? `: ${text}` : ''}`,
      orgId,
      ruleId,
      checkId,
      agentId,
      JSON.stringify({ by: who, note: text || null }),
    ],
  );
  return true;
}

/**
 * Silence notifications from a rule for a while (alerts are still tracked and recorded). minutes = 0 unmutes. What is held back until the end
 * of the mute goes along with it.
 */
export async function muteRule(
  db: Db,
  orgId: string,
  ruleId: string,
  minutes: number,
): Promise<boolean> {
  return inTransaction(db, async (client) => {
    const r = await client.query(
      `UPDATE alert_rules SET muted_until = CASE WHEN $3 > 0 THEN now() + make_interval(mins => $3) ELSE NULL END WHERE id = $1 AND org_id = $2`,
      [ruleId, orgId, minutes],
    );
    if (!r.rowCount) return false;
    await client.query(
      `UPDATE alert_events e SET tell_at = COALESCE(r.muted_until, now()) FROM alert_rules r
        WHERE r.id = $1 AND e.rule_id = r.id AND e.tell_at IS NOT NULL AND e.delivery_error = 'muted'`,
      [ruleId],
    );
    return true;
  });
}

/** Delete rules with their state and recorded events: events that name the rule by id, plus older ones carrying only its name unless another rule has that name. */
export async function deleteRules(db: Db, orgId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const names = (
    await db.query('SELECT name FROM alert_rules WHERE org_id = $1 AND id = ANY($2::uuid[])', [
      orgId,
      ids,
    ])
  ).rows.map((r) => r.name as string);
  await db.query(
    `DELETE FROM alert_events e WHERE e.org_id = $1 AND e.rule_id IS NULL AND e.rule_name = ANY($3::text[])
       AND NOT EXISTS (SELECT 1 FROM alert_rules r WHERE r.org_id = $1 AND r.name = e.rule_name AND NOT (r.id = ANY($2::uuid[])))`,
    [orgId, ids, names],
  );
  const r = await db.query('DELETE FROM alert_rules WHERE org_id = $1 AND id = ANY($2::uuid[])', [
    orgId,
    ids,
  ]);
  return r.rowCount ?? 0;
}

/**
 * Closes the alerts that no result can end any more: their check was paused, their rule was turned off or changed, or their agent does not
 * run the check any more. The history says why, and channels that were told of the problem are told that it was closed. Called straight after
 * such a change, for the team it was made in, and every few seconds for every team, so it makes no difference how the change was made (a
 * page, the API, Terraform). When the rule or the check comes back, a problem that is still there starts a new alert.
 */
export async function closeEnded(db: Db, orgId: string | null = null): Promise<number> {
  return inTransaction(db, async (client) => {
    const { rows } = await client.query<
      AlertKey & {
        since: string;
        org: string;
        rule: string;
        slug: string;
        check: string;
        agent: string;
        why: string;
      }
    >(
      `SELECT * FROM (
         SELECT s.rule_id AS "ruleId", s.check_id AS "checkId", s.agent_id AS "agentId", to_json(s.since)#>>'{}' AS since, r.org_id AS org,
                r.name AS rule, c.slug, c.name AS "check", CASE WHEN a.system THEN '' ELSE a.name END AS agent,
                CASE WHEN NOT c.enabled THEN 'the check was paused'
                     WHEN NOT r.enabled THEN 'the rule was turned off'
                     WHEN NOT ${COVERS} THEN 'the rule no longer watches this check'
                     WHEN a.system <> (${PER_CHECK} OR c.type = 'heartbeat') THEN 'the rule was changed'
                     WHEN NOT a.system AND NOT a.enabled THEN 'the agent was turned off'
                     WHEN NOT a.system AND NOT ${RUNS} THEN 'the agent no longer runs this check'
                END AS why
           FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id
          WHERE s.state = 'firing' AND ($1::uuid IS NULL OR r.org_id = $1)
       ) x WHERE why IS NOT NULL ORDER BY "ruleId", "checkId", "agentId" LIMIT 1000`,
      [orgId],
    );
    if (!rows.length) return 0;
    await holdRules(
      client,
      rows.map((r) => r.ruleId),
      rows.map((r) => r.checkId),
    );
    const ended = new Set((await endAlerts(client, rows)).map(alertKey));
    const teams = new Map<string, typeof rows>();
    for (const r of rows)
      if (ended.has(alertKey(r))) teams.set(r.org, [...(teams.get(r.org) ?? []), r]);
    for (const [org, closed] of teams)
      await announce(
        client,
        org,
        closed.map((r) => ({
          ...r,
          state: 'ok',
          message: `[RESOLVED] ${r.rule}: ${r.check}${r.agent ? ` from ${r.agent}` : ''}: ${r.why}`,
          runUid: null,
          detail: { since: r.since, closed: r.why },
        })),
      );
    return ended.size;
  });
}
