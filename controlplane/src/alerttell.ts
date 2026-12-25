import { alertKey, holdRules, type AlertKey, type EventDetail } from './alertevents';
import { queueNotice, sendSoon, type Sender } from './alertoutbox';
import type { Rule } from './alertrules';
import { tellingOf, type Story } from './alerttext';
import { inBackground } from './background';
import { recentChangesText } from './changes';
import { Coalescer, mapLimit } from './coalesce';
import { asTeam, inTransaction, type Db } from './db';
import { fieldsOf, type AlertEvent } from './notify';
import { explain, type Why } from './why';
import { queueWorkflows, runWorkflows } from './workflows';

/**
 * Tells people what happened to an alert: writes the message, queues it for every channel that is to have it (alertoutbox.ts) and starts the
 * team's workflows. It works from the events that judging leaves in the alert's history (alertevents.ts). `tell_at` says that people are
 * still to be told of an event, from that moment on. Whoever tells of one pushes the moment two minutes ahead first, so nobody else does,
 * and one that was left half way comes up again by itself.
 *
 * While its rule is muted an event waits with `tell_at` at the end of the mute, marked 'muted'. If the problem is still there by then,
 * people hear of it; if it has come and gone, they never do.
 */

/** Events taken at a time, and how many of them are written up at once. */
const AT_A_TIME = 50;
const AT_ONCE = 4;
/** More events than this at a time is a storm: what costs most to find out is left out of their messages. */
const STORM = 10;
/** How long finding out more about a problem may hold back the message about it. */
const PATIENCE_MS = 3000;
/** Tries before an event is given up on. They come 15 seconds apart. */
const MAX_TRIES = 20;

/** An event that has been taken, with its rule and its check as they are now. */
interface Event extends AlertKey {
  id: string;
  /** The `tell_at` it was taken with: while the row still has it, nobody else has taken the event over. */
  taken: string;
  state: Story['state'];
  ts: Date;
  /** The short text it was recorded with. */
  message: string;
  agent: string;
  run_uid: string | null;
  detail: EventDetail & { tries?: number };
  /** It waited for the end of a mute. */
  held: boolean;
  /** The alert has ended, or started again, since. */
  outdated: boolean;
  /** It is the end of a problem nobody was told of. */
  unannounced: boolean;
  muted_until: string | null;
  rule: Rule & { message_template: string | null; severity: string };
  check: Story['check'] & { tags: string[] };
  team: string;
  others: Story['others'];
  /** Who is told, in the order the rule names them. */
  channels: string[];
}

/** Takes events whose time has come. What happened to one alert is told in order, so an event waits for the one before it. */
const take = async (db: Db, org: string): Promise<{ id: string; taken: string }[]> =>
  (
    await db.query<{ id: string; taken: string }>(
      `UPDATE alert_events SET tell_at = now() + interval '2 minutes' WHERE id IN (
         SELECT e.id FROM alert_events e
          WHERE e.org_id = $1 AND e.tell_at <= now()
            AND NOT EXISTS (SELECT 1 FROM alert_events p WHERE p.rule_id = e.rule_id AND p.check_id = e.check_id AND p.agent_id = e.agent_id
                               AND p.id < e.id AND p.tell_at < now() + interval '3 minutes')
          ORDER BY e.id LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING id::text, to_json(tell_at)#>>'{}' AS taken`,
      [org, AT_A_TIME],
    )
  ).rows;

/** SQL: the other events of the alert that event `e` is about. */
const SAME_ALERT = (x: 'n' | 's') =>
  `${x}.rule_id = e.rule_id AND ${x}.check_id = e.check_id AND ${x}.agent_id = e.agent_id AND NOT COALESCE(${x}.detail ? 'reminder', false)`;

async function read(db: Db, taken: { id: string; taken: string }[]): Promise<Event[]> {
  const { rows } = await db.query<Omit<Event, 'taken'>>(
    `SELECT e.id::text, e.rule_id AS "ruleId", e.check_id AS "checkId", e.agent_id AS "agentId", e.state, e.ts, e.message, e.agent_name AS agent, e.run_uid, e.detail,
            COALESCE(e.delivery_error = 'muted', false) AS held,
            EXISTS (SELECT 1 FROM alert_events n WHERE ${SAME_ALERT('n')} AND n.id > e.id AND n.state IN ('firing', 'ok')) AS outdated,
            e.state = 'ok' AND EXISTS (SELECT 1 FROM alert_events s WHERE ${SAME_ALERT('s')} AND s.id < e.id AND s.state = 'firing'
                 AND s.delivery_error = 'muted' AND (s.detail->>'since')::timestamptz = (e.detail->>'since')::timestamptz) AS unannounced,
            CASE WHEN r.muted_until > now() THEN to_json(r.muted_until)#>>'{}' END AS muted_until,
            to_jsonb(r) AS rule, o.name AS team,
            jsonb_build_object('name', c.name, 'slug', c.slug, 'type', c.type, 'target', c.target, 'group_name', c.group_name, 'tags', c.tags,
                               'interval_seconds', c.interval_seconds) AS "check",
            (SELECT jsonb_build_object('n', count(*), 'failing', count(*) FILTER (WHERE l.status = 'failed'))
               FROM run_latest l JOIN agents a ON a.id = l.agent_uuid AND NOT a.system
              WHERE l.check_id = c.id AND l.agent_uuid <> e.agent_id AND NOT l.maintenance
                AND l.ts > now() - GREATEST(make_interval(secs => 3 * c.interval_seconds), interval '1 hour')) AS others,
            CASE WHEN e.state = 'escalated' THEN array_remove(ARRAY[r.escalate_channel_id], NULL)
                 ELSE ARRAY(SELECT h.id FROM alert_channels h
                             WHERE h.id = r.channel_id OR h.id IN (SELECT x.channel_id FROM alert_rule_channels x WHERE x.rule_id = r.id)
                             ORDER BY h.id <> r.channel_id, h.name) END AS channels
       FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id JOIN checks c ON c.id = e.check_id JOIN orgs o ON o.id = e.org_id
      WHERE e.id = ANY($1::bigint[]) ORDER BY e.id`,
    [taken.map((t) => t.id)],
  );
  const by = new Map(taken.map((t) => [t.id, t.taken]));
  return rows.map((r) => ({ ...r, taken: by.get(r.id)! }));
}

type Run = NonNullable<Story['run']>;
async function runsOf(db: Db, uids: string[]): Promise<Map<string, Run>> {
  if (!uids.length) return new Map();
  const { rows } = await db.query<Run>(
    `SELECT uid, ts, status, error, duration_ms, extra->'data' AS data, agent_site AS site FROM runs WHERE uid = ANY($1::text[])`,
    [uids],
  );
  return new Map(rows.map((r) => [r.uid, r]));
}

/** What `work` gives, or `otherwise` when it fails or takes too long. */
function within<T>(ms: number, work: Promise<T>, otherwise: T): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<T>((done) => {
    timer = setTimeout(done, ms, otherwise);
  });
  return Promise.race([work.catch(() => otherwise), late]).finally(() => clearTimeout(timer));
}

/** An event with nothing but the short text it was recorded with. */
const plain = (e: Event): AlertEvent => ({
  state: e.state === 'ok' ? 'ok' : 'firing',
  rule: e.rule.name,
  check: e.check.slug,
  check_name: e.check.name,
  agent: e.agent,
  message: e.message,
  dedup: alertKey(e),
  severity: e.state === 'escalated' ? 'critical' : e.rule.severity,
  reminder: !!e.detail.reminder,
});

const NOTHING: Why = { reach: '', slower: '', points: '' };

/** The message of an event, and everything templates can use. */
async function writeUp(
  { db, cfg }: Sender,
  org: string,
  e: Event,
  run: Run | null,
  storm: boolean,
): Promise<AlertEvent> {
  const over = e.state === 'ok';
  const [why, changes] = await Promise.all([
    over || !run || e.rule.kind === 'no_data'
      ? NOTHING
      : within(PATIENCE_MS, explain(db, e.checkId, run.uid, { steps: !storm }), NOTHING),
    over ? '' : within(PATIENCE_MS, recentChangesText(db, org, e.checkId), ''),
  ]);
  const event = tellingOf({
    ...e,
    run,
    why,
    changes,
    dedup: alertKey(e),
    publicUrl: cfg.publicUrl,
    page: `/alerts/state/${e.ruleId}/${e.checkId}/${e.agentId}`,
  });
  // why an alert was closed is what its short text says
  return e.detail.closed
    ? { ...event, message: e.message, fields: { ...event.fields!, message: e.message } }
    : event;
}

/** Leaves an event alone, for good or until a later moment. */
const leave = (db: Db, e: Event, until: string | null, message: string) =>
  db.query(
    `UPDATE alert_events SET message = $3, delivery_error = 'muted', tell_at = $4::timestamptz WHERE id = $1 AND tell_at = $2::timestamptz`,
    [e.id, e.taken, message, until],
  );

async function tell(s: Sender, org: string, e: Event, run: Run | null, storm: boolean) {
  const { db } = s;
  // it was held back, and what has happened since says how things are now
  if (e.held && e.outdated) return void (await leave(db, e, null, e.message));
  // when the message cannot be written or kept, people still get the short one
  const event = e.detail.tries
    ? plain(e)
    : await writeUp(s, org, e, run, storm).catch((err) => {
        console.error('the message of an alert could not be written:', err);
        return plain(e);
      });
  if (e.muted_until) {
    // a reminder is not made up for later: the next one comes by itself when the mute is over
    const later = !e.detail.reminder && e.state !== 'escalated';
    return void (await leave(db, e, later ? e.muted_until : null, event.message));
  }
  // the end of what nobody heard of, or of an alert that was closed by hand, only matters to who still believes it is firing
  const quietly = e.unannounced || !!e.detail.closed;
  const start = e.state === 'firing' && !e.detail.reminder;
  const { lanes, runs } = await inTransaction(db, async (client) => {
    await holdRules(client, [e.ruleId], [e.checkId]);
    const mine = await client.query(
      'UPDATE alert_events SET message = $3, delivery_error = NULL, tell_at = NULL WHERE id = $1 AND tell_at = $2::timestamptz',
      [e.id, e.taken, event.message],
    );
    if (!mine.rowCount) return { lanes: [], runs: [] }; // this took so long that somebody else has it now, or the rule was muted meanwhile
    if (start && e.held)
      await client.query(
        `UPDATE alert_state SET told_at = now() WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3 AND state = 'firing' AND since = $4::timestamptz`,
        [e.ruleId, e.checkId, e.agentId, e.detail.since],
      );
    const lanes = await queueNotice(client, {
      org,
      alert: alertKey(e),
      of: e,
      state: e.state,
      reminder: !!e.detail.reminder,
      since: e.detail.since,
      event,
      eventId: e.id,
      channels: e.channels,
      told: e.state === 'ok' ? (quietly ? 'only' : 'too') : undefined,
    });
    if (!lanes.length) {
      if (e.unannounced)
        await client.query(`UPDATE alert_events SET delivery_error = 'muted' WHERE id = $1`, [
          e.id,
        ]);
      // nothing more will happen to this event, so open pages hear of it now
      await client.query(`SELECT changes_notify('a', $1, ARRAY[$2::uuid])`, [org, e.checkId]);
    }
    const runs =
      start || (e.state === 'ok' && !quietly)
        ? await queueWorkflows(client, {
            orgId: org,
            ruleId: e.ruleId,
            checkId: e.checkId,
            agentId: e.agentId,
            tags: e.check.tags,
            checkType: e.check.type,
            state: event.state === 'ok' ? 'ok' : 'firing',
            fields: fieldsOf(event),
          })
        : [];
    return { lanes, runs };
  });
  sendSoon(s, lanes);
  runWorkflows(s, org, runs);
}

/** Something went wrong: the event comes up again soon, with its short text in case the longer one was the trouble. */
async function tryAgain(db: Db, e: Event, err: Error): Promise<void> {
  console.error(`people could not be told of an alert (${e.rule.name}):`, err.message);
  const tries = (e.detail.tries ?? 0) + 1;
  await db.query(
    `UPDATE alert_events SET detail = detail || jsonb_build_object('tries', $3::int),
            tell_at = CASE WHEN $4 THEN now() + interval '15 seconds' END,
            delivered = CASE WHEN $4 THEN delivered ELSE false END, delivery_error = CASE WHEN $4 THEN delivery_error ELSE $5 END
      WHERE id = $1 AND tell_at = $2::timestamptz`,
    [e.id, e.taken, tries, tries < MAX_TRIES, `it could not be sent: ${err.message}`.slice(0, 500)],
  );
}

async function tellTeam(s: Sender, org: string): Promise<void> {
  for (;;) {
    const taken = await take(s.db, org);
    if (!taken.length) return;
    const events = await read(s.db, taken);
    const runs = await runsOf(
      s.db,
      events.flatMap((e) => (e.run_uid ? [e.run_uid] : [])),
    );
    await mapLimit(events, AT_ONCE, (e) =>
      tell(s, org, e, runs.get(e.run_uid ?? '') ?? null, taken.length > STORM).catch((err) =>
        tryAgain(s.db, e, err as Error),
      ),
    );
  }
}

const tellers = new WeakMap<Db, Coalescer<Sender, void>>();

/** Has people told of what has happened to a team's alerts, without waiting for it. */
export function tellSoon(s: Sender, org: string): void {
  let teller = tellers.get(s.db);
  if (!teller) {
    teller = new Coalescer<Sender, void>(
      async (team, asked) => {
        await asTeam(team, () => tellTeam(asked[0], team));
        return asked.map(() => undefined);
      },
      {
        perKey: 1,
        overall: Math.max(2, Math.floor(s.cfg.dbPoolMax * 0.2)),
        maxItems: Number.POSITIVE_INFINITY,
      },
    );
    tellers.set(s.db, teller);
  }
  inBackground('telling people of an alert', teller.add(org, s));
}

/** Tells of what nobody has been told of yet: a mute that is over, an alert closed by hand, what a server that stopped left behind. */
export async function tellTick(s: Sender): Promise<number> {
  const { rows } = await s.db.query<{ org_id: string }>(
    'SELECT DISTINCT org_id FROM alert_events WHERE tell_at <= now()',
  );
  for (const r of rows) tellSoon(s, r.org_id);
  return rows.length;
}
