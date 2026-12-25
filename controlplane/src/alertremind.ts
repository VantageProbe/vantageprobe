import { alertKey, announce, holdRules, type AlertKey } from './alertevents';
import { judge, lookAgain, seenDetail, shortText } from './alertjudge';
import type { Sender } from './alertoutbox';
import { tellSoon } from './alerttell';
import { mapLimit } from './coalesce';
import { asTeam, inTransaction, type Db } from './db';
import { ACTIVE_NOW } from './maintenance';

/**
 * Speaks up again about alerts that nobody has taken on: a reminder to the rule's channels every so many minutes, and once to its escalation
 * channel. This goes by the clock, so it also happens for a check that runs once a day or has stopped reporting. Not while the rule is
 * muted or maintenance is planned, and not when the alert turns out to be over: the newest results are looked at first.
 */

interface Due extends AlertKey {
  org: string;
  since: string;
  reminded: string | null;
  remind: boolean;
  escalate: boolean;
}

/** SQL: the channel with this id exists and is switched on. */
const ON = (id: string) =>
  `EXISTS (SELECT 1 FROM alert_channels h WHERE h.id = ${id} AND h.enabled)`;

/** Teams looked at at the same time. */
const TEAMS_AT_ONCE = 4;
/** Alerts spoken up about in one go; the rest follows a few seconds later. */
const AT_A_TIME = 1000;

const due = async (db: Db): Promise<Due[]> =>
  (
    await db.query<Due>(
      `SELECT * FROM (
         SELECT r.org_id AS org, s.rule_id AS "ruleId", s.check_id AS "checkId", s.agent_id AS "agentId", to_json(s.since)#>>'{}' AS since,
                to_json(s.reminded_at)#>>'{}' AS reminded,
                COALESCE(COALESCE(GREATEST(s.told_at, s.last_notified, s.reminded_at), s.since) < now() - make_interval(mins => r.renotify_minutes), false)
                  AND (${ON('r.channel_id')} OR EXISTS (SELECT 1 FROM alert_rule_channels x WHERE x.rule_id = r.id AND ${ON('x.channel_id')})) AS remind,
                s.escalated_at IS NULL AND COALESCE(GREATEST(s.since, s.told_at) < now() - make_interval(mins => r.escalate_after_minutes), false)
                  AND ${ON('r.escalate_channel_id')} AS escalate
           FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id AND r.enabled JOIN checks c ON c.id = s.check_id AND c.enabled
          WHERE s.state = 'firing' AND s.acked_at IS NULL AND (r.renotify_minutes IS NOT NULL OR r.escalate_after_minutes IS NOT NULL)
            AND (r.muted_until IS NULL OR r.muted_until <= now())
            AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.tell_at IS NOT NULL AND e.rule_id = s.rule_id AND e.check_id = s.check_id AND e.agent_id = s.agent_id)
            AND NOT EXISTS (SELECT 1 FROM maintenance_windows w WHERE w.org_id = r.org_id AND (w.check_id IS NULL OR w.check_id = s.check_id)
                             AND (w.agent_id IS NULL OR w.agent_id = s.agent_id) AND ${ACTIVE_NOW})
       ) d WHERE remind OR escalate ORDER BY since LIMIT $1`,
      [AT_A_TIME],
    )
  ).rows;

/** Reminds of alerts and escalates them where it is time. Returns how many times. */
export async function remindTick(s: Sender): Promise<number> {
  const teams = new Map<string, Due[]>();
  for (const d of await due(s.db)) teams.set(d.org, [...(teams.get(d.org) ?? []), d]);
  let n = 0;
  await mapLimit([...teams], TEAMS_AT_ONCE, async ([org, alerts]) => {
    try {
      n += await asTeam(org, () => remind(s, org, alerts));
    } catch (e) {
      console.error('a team could not be reminded of its alerts:', (e as Error).message);
    }
  });
  return n;
}

async function remind(s: Sender, org: string, alerts: Due[]): Promise<number> {
  const subjects = alerts.map((a) => ({ checkId: a.checkId, agentId: a.agentId }));
  const missed = await judge(s, org, subjects);
  const judged = alerts.filter((_, i) => !missed.has(subjects[i]));
  if (!judged.length) return 0;
  const sights = await lookAgain(s, org, judged);
  const still = judged.filter((a) => sights.get(alertKey(a))?.on);
  if (!still.length) return 0;

  const events = await inTransaction(s.db, async (client) => {
    await holdRules(
      client,
      still.map((a) => a.ruleId),
      still.map((a) => a.checkId),
    );
    // only what is still as it was: not acknowledged or over meanwhile, and not already done by another server
    const { rows } = await client.query<
      AlertKey & { remind: boolean; escalate: boolean; agent: string }
    >(
      `WITH mine AS (
         SELECT s.rule_id, s.check_id, s.agent_id, w.remind, w.escalate FROM alert_state s
           JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[], $5::timestamptz[], $6::bool[], $7::bool[])
                AS w(rule_id, check_id, agent_id, since, reminded_at, remind, escalate)
             ON w.rule_id = s.rule_id AND w.check_id = s.check_id AND w.agent_id = s.agent_id AND w.since = s.since
          WHERE s.state = 'firing' AND s.acked_at IS NULL AND s.reminded_at IS NOT DISTINCT FROM w.reminded_at AND NOT (w.escalate AND s.escalated_at IS NOT NULL)
          ORDER BY s.rule_id, s.check_id, s.agent_id FOR UPDATE OF s
       )
       UPDATE alert_state s SET reminded_at = CASE WHEN m.remind THEN now() ELSE s.reminded_at END, escalated_at = CASE WHEN m.escalate THEN now() ELSE s.escalated_at END
         FROM mine m JOIN agents a ON a.id = m.agent_id WHERE s.rule_id = m.rule_id AND s.check_id = m.check_id AND s.agent_id = m.agent_id
       RETURNING s.rule_id AS "ruleId", s.check_id AS "checkId", s.agent_id AS "agentId", m.remind, m.escalate, CASE WHEN a.system THEN '' ELSE a.name END AS agent`,
      [
        still.map((a) => a.ruleId),
        still.map((a) => a.checkId),
        still.map((a) => a.agentId),
        still.map((a) => a.since),
        still.map((a) => a.reminded),
        still.map((a) => a.remind),
        still.map((a) => a.escalate),
      ],
    );
    const since = new Map(still.map((a) => [alertKey(a), a.since]));
    const made = rows.flatMap((r) => {
      const { rule, check, ...sight } = sights.get(alertKey(r))!;
      const agent = sight.run?.agentName ?? r.agent;
      const event = (escalated: boolean) => ({
        ruleId: r.ruleId,
        checkId: r.checkId,
        agentId: r.agentId,
        rule: rule.name,
        slug: check.slug,
        agent,
        state: escalated ? ('escalated' as const) : ('firing' as const),
        message: shortText(escalated ? 'ESCALATED' : 'STILL FIRING', rule, check.name, agent),
        runUid: sight.run?.uid ?? null,
        detail: {
          ...seenDetail(rule, since.get(alertKey(r))!, sight),
          ...(escalated ? {} : { reminder: true as const }),
        },
      });
      return [...(r.remind ? [event(false)] : []), ...(r.escalate ? [event(true)] : [])];
    });
    await announce(client, org, made);
    return made;
  });
  if (events.length) tellSoon(s, org);
  return events.length;
}
