import { inBackground } from './background';
import { jsonText } from './bulk';
import { Coalescer } from './coalesce';
import type { Config } from './config';
import { asTeam, inTransaction, type Db } from './db';
import { outboundFetch, type FetchLike } from './destinations';
import type { Mailer } from './mailer';
import { deliver, type AlertEvent, type Channel, type Delivery } from './notify';
import type { Fields } from './templating';

/**
 * Where notices wait until they are delivered. Whatever has something to say about an alert (a rule, an objective, a measure, an endpoint
 * test) queues it here in the transaction that changes the alert, so no change goes untold, and a receiver that is down is told later.
 *
 * What one alert has to say to one channel is a lane. Its notices go out one after the other, in the order they were made, so "resolved"
 * never arrives before "firing". Lanes do not wait for each other: a receiver that does not answer holds up nobody else.
 */

/** What sending needs: the database, the settings and, in tests, stand-ins for the network and the mail server. */
export interface Sender {
  db: Db;
  cfg: Config;
  /** Without one, the guarded outbound fetch is used (what production runs with). */
  fetch?: FetchLike;
  mail?: Mailer;
}

type Client = Pick<Db, 'query'>;

/** Tries before a notice is given up on, and the wait after each failure. */
export const MAX_ATTEMPTS = 7;
const WAIT_SECONDS = [30, 120, 300, 900, 1800, 3600];
export const waitAfter = (failures: number): number =>
  WAIT_SECONDS[Math.min(failures, WAIT_SECONDS.length) - 1] ?? 3600;

/** A receiver that said "no" in a way that will not change (not a timeout, not "slow down") is not asked again. */
export const permanent = (error: string | null): boolean =>
  !!error && (/^HTTP 4(?!08|29)\d\d/.test(error) || error === 'no recipients');

/** Something to say about an alert, to one or more channels. */
export interface Notice {
  org: string;
  /** Which alert, as receivers know it (their dedup key): rule:check:agent, slo:<id>, measure:<id>:<group> or endpoint:<id>. */
  alert: string;
  /** The rule, the check and the agent, when it is a rule's alert. */
  of?: { ruleId: string; checkId: string; agentId: string };
  state: 'firing' | 'escalated' | 'ok';
  reminder?: boolean;
  /** When the problem started. */
  since: string | Date;
  event: AlertEvent;
  /** The row of the alert's history (alert_events) it is about: what becomes of it is written there. */
  eventId: string;
  /** Who is told, in the order the rule names them. */
  channels: string[];
  /** Whether channels that were told of the problem, and not yet that it ended, are told too, or nobody but them. */
  told?: 'too' | 'only';
}

/** One channel and what became of telling it, as the alert's history keeps it. */
export interface Told {
  name: string;
  /** Null: it is still being told. */
  delivered: boolean | null;
  error: string | null;
  /** It failed, and will be tried again. */
  again?: true;
}

/** What one alert has to say to one channel. */
export interface Lane {
  org: string;
  alert: string | null;
  channel: string | null;
  /** A notice queued by an earlier version, which had no lanes: it is alone in one, and carries its channel itself. */
  row?: string | null;
}

/**
 * Queues a notice for its channels, has the alert's history name them, and returns the lanes it went to. To be called in the transaction
 * that records the event; `sendSoon` after it. A channel that is listed twice (the same address under two names) gets it once.
 */
export async function queueNotice(client: Client, n: Notice): Promise<Lane[]> {
  const { rows } = await client.query<{ channel: string; name: string }>(
    `WITH waiting AS (
       SELECT DISTINCT channel_id AS id FROM alert_outbox
        WHERE $11 AND alert_key = $2 AND channel_id IS NOT NULL AND (open OR (status = 'pending' AND state <> 'ok'))
     ), told AS (
       SELECT DISTINCT ON (c.kind, c.url) c.id, c.name, c.kind
         FROM alert_channels c LEFT JOIN waiting w ON w.id = c.id
        WHERE c.org_id = $1 AND (w.id IS NOT NULL OR (c.enabled AND c.id = ANY($10::uuid[])))
        ORDER BY c.kind, c.url, w.id IS NULL, array_position($10::uuid[], c.id)
     )
     INSERT INTO alert_outbox (dedup_key, org_id, alert_key, rule_id, check_id, agent_id, state, reminder, since, event, event_id, channel_id, channel)
     SELECT 'event:' || $9::text || ':' || t.id, $1, $2, $3, $4, $5, $6, $7, $8, $12, $9::bigint, t.id, jsonb_build_object('name', t.name, 'kind', t.kind)
       FROM told t ORDER BY array_position($10::uuid[], t.id), t.name
     ON CONFLICT (dedup_key) DO NOTHING RETURNING channel_id AS channel, channel->>'name' AS name`,
    [
      n.org,
      n.alert,
      n.of?.ruleId ?? null,
      n.of?.checkId ?? null,
      n.of?.agentId ?? null,
      n.state,
      n.reminder ?? false,
      n.since,
      n.eventId,
      n.told === 'only' ? [] : n.channels,
      n.told !== undefined,
      jsonText(n.event),
    ],
  );
  if (rows.length)
    await client.query(
      `UPDATE alert_events SET detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('told', $2::jsonb) WHERE id = $1`,
      [
        n.eventId,
        JSON.stringify(rows.map((r): Told => ({ name: r.name, delivered: null, error: null }))),
      ],
    );
  return rows.map((r) => ({ org: n.org, alert: n.alert, channel: r.channel }));
}

/** The change of an alert that is not a rule's: of an objective, a measure or an endpoint test. */
export interface Change {
  org: string;
  /** Which alert (see Notice). */
  alert: string;
  since: string | Date;
  event: AlertEvent & { state: 'firing' | 'ok' };
  /** Who is told, if anybody. */
  channel: string | null;
  /** What else the history keeps of it. */
  detail?: Record<string, unknown>;
}

/** Writes such a change to the history and queues the notice of it. To be called in the transaction that makes the change. */
export async function recordChange(client: Client, c: Change): Promise<Lane[]> {
  const { state, rule, check, agent, message } = c.event;
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, org_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text`,
    [rule, check, agent, state, message, c.org, jsonText(c.detail ?? {})],
  );
  const lanes = await queueNotice(client, {
    ...c,
    state,
    eventId: rows[0].id,
    channels: c.channel ? [c.channel] : [],
    told: state === 'ok' ? 'too' : undefined,
  });
  if (!lanes.length) await client.query(`SELECT changes_notify('a', $1, '{}'::uuid[])`, [c.org]);
  return lanes;
}

interface Row {
  id: string;
  alert_key: string | null;
  channel_id: string | null;
  rule_id: string | null;
  check_id: string | null;
  agent_id: string | null;
  state: string;
  reminder: boolean;
  channel: Channel & { name: string };
  event: AlertEvent;
  event_id: string | null;
  attempts: number;
  last_error: string | null;
  reached: string[] | null;
  /** Its time has come (a notice that failed waits before it is tried again). */
  due: boolean;
  /** Somebody is sending it at this moment. */
  busy: boolean;
  /** It has waited for more than a minute, or for more than a day. */
  old: boolean;
  ancient: boolean;
}

/** SQL: is the alert of the outbox row `o` firing? */
const FIRING = `(CASE split_part(o.alert_key, ':', 1)
    WHEN 'slo' THEN EXISTS (SELECT 1 FROM slo_state s WHERE s.slo_id::text = split_part(o.alert_key, ':', 2) AND s.level <> 'ok')
    WHEN 'endpoint' THEN EXISTS (SELECT 1 FROM endpoint_alert_state s WHERE s.test_id::text = split_part(o.alert_key, ':', 2) AND s.state = 'firing')
    WHEN 'measure' THEN EXISTS (SELECT 1 FROM measure_alert_state s WHERE 'measure:' || s.alert_id || ':' || s.key = o.alert_key)
    ELSE EXISTS (SELECT 1 FROM alert_state s WHERE s.rule_id = o.rule_id AND s.check_id = o.check_id AND s.agent_id = o.agent_id AND s.state = 'firing')
  END)`;

/** Is there no point in sending this any more: a problem that is over, or speaking up again about one that somebody has taken on since? */
async function pointless(client: Client, r: Row): Promise<boolean> {
  const nagging = r.reminder || r.state === 'escalated';
  if (r.state === 'ok' || !(r.attempts > 0 || r.old || nagging)) return false;
  const { rows } = await client.query<{ firing: boolean; acked: boolean }>(
    `SELECT ${FIRING} AS firing,
            EXISTS (SELECT 1 FROM alert_state s WHERE s.rule_id = o.rule_id AND s.check_id = o.check_id AND s.agent_id = o.agent_id AND s.acked_at IS NOT NULL) AS acked
       FROM alert_outbox o WHERE o.id = $1`,
    [r.id],
  );
  return !rows[0].firing || (nagging && rows[0].acked);
}

/**
 * Which notices of a lane a newer one makes pointless: one that was tried and failed (the newer one says how things are now), and one that
 * waits while the newer one repeats what it says.
 */
export const outdated = <T extends Pick<Row, 'attempts' | 'state'>>(rows: T[]): T[] =>
  rows.filter((r, i) => {
    const newer = rows[i + 1];
    return !!newer && (r.attempts > 0 || (r.state === 'firing' && newer.state === 'firing'));
  });

const COLUMNS = `id::text, alert_key, channel_id, rule_id, check_id, agent_id, state, reminder, channel, event, event_id::text, attempts, last_error, reached,
  next_attempt_at <= now() AS due, COALESCE(sending_until > now(), false) AS busy, created_at < now() - interval '1 minute' AS old,
  created_at < now() - interval '1 day' AS ancient`;

/**
 * Takes the next notice of a lane to send, or none when there is nothing to do now, and drops the ones there is no point in sending. It is
 * taken for two minutes, so no other server sends it or what comes after it, and it comes due again by itself if this one stops half way.
 * The try is counted now: a notice that brings the server down is not tried for ever.
 */
const take = (db: Db, lane: Lane): Promise<{ next?: Row; dropped: Row[] }> =>
  inTransaction(db, async (client) => {
    const { rows } = await (lane.row
      ? client.query<Row>(
          `SELECT ${COLUMNS} FROM alert_outbox WHERE status = 'pending' AND id = $1 FOR UPDATE`,
          [lane.row],
        )
      : client.query<Row>(
          `SELECT ${COLUMNS} FROM alert_outbox WHERE status = 'pending' AND alert_key = $1 AND channel_id = $2 ORDER BY id FOR UPDATE`,
          [lane.alert, lane.channel],
        ));
    if (rows.some((r) => r.busy)) return { dropped: [] }; // whoever is sending it goes on with the rest of the lane
    const dropped = outdated(rows);
    let next: Row | undefined;
    for (const r of rows.filter((x) => !dropped.includes(x))) {
      if (!r.due) break;
      if (await pointless(client, r)) dropped.push(r);
      else {
        next = r;
        break;
      }
    }
    if (dropped.length)
      await client.query(
        `UPDATE alert_outbox SET status = 'superseded', last_error = 'the alert changed before this was sent', sending_until = NULL WHERE id = ANY($1::bigint[])`,
        [dropped.map((r) => r.id)],
      );
    if (next) {
      await client.query(
        `UPDATE alert_outbox SET attempts = attempts + 1, sending_until = now() + interval '2 minutes', next_attempt_at = now() + interval '2 minutes' WHERE id = $1`,
        [next.id],
      );
      next.attempts++;
    }
    return { next, dropped };
  });

/** Sends the next notice of a lane. False when there is nothing to send now. */
async function sendNext(s: Sender, lane: Lane): Promise<boolean> {
  const { next, dropped } = await take(s.db, lane);
  if (dropped.length) await inTransaction(s.db, (c) => writeHistory(c, lane.org, dropped));
  if (!next) return false;
  await settle(s.db, lane.org, next, await tryToSend(s, lane.org, next));
  return true;
}

async function tryToSend(s: Sender, org: string, row: Row): Promise<Delivery & { no?: true }> {
  if (row.attempts > MAX_ATTEMPTS)
    return { delivered: false, error: 'the server stopped each time it sent this', no: true };
  let channel: Channel = { ...row.channel, org_id: org };
  if (row.channel_id) {
    // as it is now: an address that was corrected is used for what is still waiting
    const { rows } = await s.db.query<Omit<Channel, 'org_id'> & { enabled: boolean }>(
      'SELECT kind, url, sign_secret, settings, enabled FROM alert_channels WHERE id = $1 AND org_id = $2',
      [row.channel_id, org],
    );
    if (!rows[0]?.enabled)
      return {
        delivered: false,
        error: rows[0] ? 'the channel is switched off' : 'the channel was deleted',
        no: true,
      };
    channel = { ...rows[0], org_id: org };
  }
  return deliver(
    s.db,
    s.cfg,
    s.fetch ?? outboundFetch,
    s.mail,
    channel,
    row.event,
    row.reached ?? [],
  );
}

/**
 * Writes down what became of a try: it was delivered, it is tried again later, or it is given up on. The alert's state, its history and the
 * outbox are locked in the order in which deleting a rule goes through them, so the two never wait for each other.
 */
async function settle(db: Db, org: string, row: Row, r: Delivery & { no?: true }): Promise<void> {
  // a receiver that says when to come back has not failed: it is asked again then, for a day at most
  const later = !r.delivered && r.wait !== undefined && !row.ancient;
  const again =
    later || (!r.delivered && !r.no && !permanent(r.error) && row.attempts < MAX_ATTEMPTS);
  const status = r.delivered ? 'sent' : again ? 'pending' : 'dead';
  await inTransaction(db, async (client) => {
    if (status === 'sent' && row.state === 'firing' && row.rule_id)
      await client.query(
        `UPDATE alert_state SET last_notified = now() WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3 AND state = 'firing'`,
        [row.rule_id, row.check_id, row.agent_id],
      );
    await holdHistory(client, [row]);
    await client.query(
      `UPDATE alert_outbox SET status = $2, last_error = $3, attempts = $4, sending_until = NULL, next_attempt_at = now() + make_interval(secs => $5),
              sent_at = CASE WHEN $2 = 'sent' THEN now() END, open = ($2 = 'sent' AND state <> 'ok' AND alert_key IS NOT NULL), reached = $6 WHERE id = $1`,
      [
        row.id,
        status,
        r.error?.slice(0, 1000) ?? null,
        later ? row.attempts - 1 : row.attempts,
        r.wait ?? waitAfter(row.attempts),
        r.reached ?? null,
      ],
    );
    // this channel knows the latest now, or there is no telling it: what it was told before is settled with it
    if (row.alert_key && (status === 'sent' || (status === 'dead' && row.state === 'ok')))
      await client.query(
        'UPDATE alert_outbox SET open = false WHERE alert_key = $1 AND channel_id = $2 AND open AND id <> $3',
        [row.alert_key, row.channel_id, row.id],
      );
    // it wants to be left alone, so whatever else waits for it does not ask either
    if (later && row.channel_id)
      await client.query(
        `UPDATE alert_outbox SET next_attempt_at = now() + make_interval(secs => $2) WHERE id IN (
           SELECT id FROM alert_outbox WHERE status = 'pending' AND channel_id = $1 AND next_attempt_at < now() + make_interval(secs => $2)
              ORDER BY id FOR UPDATE SKIP LOCKED)`,
        [row.channel_id, r.wait],
      );
    await writeHistory(client, org, [row]);
  });
}

const eventsOf = (about: Pick<Row, 'event_id'>[]): string[] => [
  ...new Set(about.flatMap((r) => (r.event_id ? [r.event_id] : []))),
];

/** Two channels can be done with one notice at the same moment: whoever writes its history last must have seen both. */
const holdHistory = (client: Client, about: Pick<Row, 'event_id'>[]) =>
  client.query('SELECT 1 FROM alert_events WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [
    eventsOf(about),
  ]);

/** Has the alert's history say what has become of its notices, and open pages show it. */
async function writeHistory(
  client: Client,
  org: string,
  about: Pick<Row, 'event_id' | 'check_id'>[],
): Promise<void> {
  const events = eventsOf(about);
  if (!events.length) return;
  await holdHistory(client, about);
  const { rows } = await client.query<{
    event_id: string;
    name: string;
    status: string;
    last_error: string | null;
    attempts: number;
  }>(
    `SELECT event_id::text, channel->>'name' AS name, status, last_error, attempts FROM alert_outbox WHERE event_id = ANY($1::bigint[]) ORDER BY id`,
    [events],
  );
  for (const id of events) {
    const told = rows
      .filter((r) => r.event_id === id)
      .map((r): Told => {
        if (r.status === 'sent') return { name: r.name, delivered: true, error: null };
        if (r.status === 'pending')
          return r.last_error
            ? { name: r.name, delivered: false, error: r.last_error, again: true }
            : { name: r.name, delivered: null, error: null };
        const tries =
          r.status === 'dead' && r.attempts > 1 ? ` (gave up after ${r.attempts} tries)` : '';
        return { name: r.name, delivered: false, error: `${r.last_error ?? 'failed'}${tries}` };
      });
    const errors = told
      .filter((t) => t.error)
      .map((t) => (told.length > 1 ? `${t.name}: ${t.error}` : t.error));
    await client.query(
      `UPDATE alert_events SET delivered = $2, delivery_error = $3, detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('told', $4::jsonb) WHERE id = $1`,
      [
        id,
        errors.length ? false : told.every((t) => t.delivered) ? true : null,
        errors.join('; ') || null,
        JSON.stringify(told),
      ],
    );
  }
  const checks = [...new Set(about.flatMap((r) => (r.check_id ? [r.check_id] : [])))];
  await client.query(`SELECT changes_notify('a', $1, $2::uuid[])`, [org, checks]);
}

/** Notices sent at the same time: to one channel, and altogether. */
const PER_CHANNEL = 4;
const OVERALL = 40;

type Job = { s: Sender; lane: Lane };
const senders = new WeakMap<Db, Coalescer<Job, void>>();

/** Sends what waits in a lane, one notice after the other. A lane is worked on once at a time, however often it is asked for. */
function laneSender(db: Db): Coalescer<Job, void> {
  let lanes = senders.get(db);
  if (!lanes) {
    const one = new Coalescer<Job, boolean>(
      (_channel, [{ s, lane }]) => asTeam(lane.org, () => sendNext(s, lane)).then((sent) => [sent]),
      { perKey: PER_CHANNEL, overall: OVERALL, maxItems: 1 },
    );
    lanes = new Coalescer<Job, void>(
      async (key, asked) => {
        while (await one.add(asked[0].lane.channel ?? key, asked[0]));
        return asked.map(() => undefined);
      },
      { perKey: 1, maxItems: Number.POSITIVE_INFINITY },
    );
    senders.set(db, lanes);
  }
  return lanes;
}

/** Has notices that were queued sent now, without waiting for it. */
export function sendSoon(s: Sender, lanes: Lane[]): void {
  for (const l of lanes)
    inBackground(
      'sending an alert notice',
      laneSender(s.db).add(l.row ?? `${l.alert} ${l.channel}`, { s, lane: l }),
    );
}

/** Has what has come due sent: tries that failed before, and what a server that stopped left behind. Returns how many lanes that is. */
export async function outboxTick(s: Sender): Promise<number> {
  const { rows } = await s.db.query<Lane>(
    `SELECT DISTINCT org_id AS org, alert_key AS alert, channel_id AS channel, CASE WHEN alert_key IS NULL OR channel_id IS NULL THEN id::text END AS row
       FROM alert_outbox WHERE status = 'pending' AND next_attempt_at <= now() LIMIT 5000`,
  );
  sendSoon(s, rows);
  return rows.length;
}

/**
 * Tells channels that a problem they were told of is over when nothing else will: its rule, check or agent was deleted, and the alert and
 * its history with it. Without this the incident it opened in another system would stay open. Returns how many channels are told.
 */
export async function closeLeftOpen(s: Sender): Promise<number> {
  const { rows } = await s.db.query<{
    id: string;
    org_id: string;
    alert_key: string;
    channel_id: string;
    event: AlertEvent;
    why: string;
    known: boolean;
  }>(
    `SELECT o.id::text, o.org_id, o.alert_key, o.channel_id, o.event, EXISTS (SELECT 1 FROM alert_channels c WHERE c.id = o.channel_id) AS known,
            CASE split_part(o.alert_key, ':', 1)
              WHEN 'slo' THEN 'the objective was deleted'
              WHEN 'measure' THEN CASE WHEN EXISTS (SELECT 1 FROM measure_alerts m WHERE m.id::text = split_part(o.alert_key, ':', 2)) THEN 'the alert was changed' ELSE 'the alert was deleted' END
              WHEN 'endpoint' THEN 'the test was deleted'
              ELSE CASE WHEN o.check_id IS NULL THEN 'the check was deleted' WHEN o.rule_id IS NULL THEN 'the rule was deleted'
                        WHEN NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = o.agent_id) THEN 'the agent was deleted' ELSE 'it is over' END
            END AS why
       FROM alert_outbox o
      WHERE o.open AND NOT ${FIRING}
        AND NOT EXISTS (SELECT 1 FROM alert_outbox p WHERE p.status = 'pending' AND p.alert_key = o.alert_key AND p.channel_id = o.channel_id)
        AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.tell_at IS NOT NULL AND e.rule_id = o.rule_id AND e.check_id = o.check_id AND e.agent_id = o.agent_id)
      ORDER BY o.id LIMIT 1000`,
  );
  const gone = rows.filter((r) => !r.known);
  if (gone.length)
    await s.db.query('UPDATE alert_outbox SET open = false WHERE id = ANY($1::bigint[])', [
      gone.map((r) => r.id),
    ]);
  const told = rows.filter((r) => r.known);
  if (!told.length) return 0;
  const { rows: queued } = await s.db.query<Lane>(
    `INSERT INTO alert_outbox (dedup_key, org_id, alert_key, rule_id, check_id, agent_id, state, since, channel, channel_id, event)
     SELECT 'end:' || o.id, o.org_id, o.alert_key, o.rule_id, o.check_id, o.agent_id, 'ok', o.since, o.channel, o.channel_id, w.event
       FROM unnest($1::bigint[], $2::jsonb[]) AS w(id, event) JOIN alert_outbox o ON o.id = w.id
     ON CONFLICT (dedup_key) DO NOTHING RETURNING org_id AS org, alert_key AS alert, channel_id AS channel`,
    [told.map((r) => r.id), told.map((r) => jsonText(ended(r.event, r.why)))],
  );
  sendSoon(s, queued);
  return queued.length;
}

/** The "resolved" for a notice that said "firing", made from it alone. */
function ended(was: AlertEvent, why: string): AlertEvent {
  const where = was.fields?.locations || was.agent;
  const message = `[RESOLVED] ${was.rule}${was.check ? `: ${was.check_name ?? was.check}` : ''}${where ? ` from ${where}` : ''}: ${why}`;
  const fields: Fields | undefined = was.fields && {
    ...was.fields,
    state: 'ok',
    status: 'RESOLVED',
    reminder: 'false',
    time: new Date().toISOString(),
    error: '',
    what: '',
    why: '',
    changes: '',
    others: '',
    message,
  };
  return { ...was, state: 'ok', reminder: false, message, fields };
}

/** Forgets what was settled more than 14 days ago. What a channel still has to be told the end of is kept, however long that takes. */
export async function outboxRetention(db: Db): Promise<number> {
  const r = await db.query(
    `DELETE FROM alert_outbox WHERE status <> 'pending' AND NOT open AND created_at < now() - interval '14 days'`,
  );
  return r.rowCount ?? 0;
}
