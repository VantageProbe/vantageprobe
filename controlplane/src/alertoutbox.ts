import type { Db } from './db';
import type { Config } from './config';
import type { Mailer } from './mailer';
import { deliver, type AlertEvent, type Channel } from './notify';
import type { FetchLike } from './alerts';
import { outboundFetch } from './destinations';

/** Anything with a query method: the pool, or one connection inside a transaction. */
interface Queryable {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export interface Notice {
  key: string; // rule:check:agent:state:since:channel; the same change is never queued twice
  orgId: string;
  ruleId: string;
  checkId: string;
  agentId: string;
  state: string;
  reminder: boolean;
  since: Date;
  channel: Channel & { name: string };
  event: AlertEvent;
}

/** Tries before a notice is given up on, and the wait after each failure. */
export const MAX_ATTEMPTS = 7;
const WAIT_SECONDS = [30, 120, 300, 900, 1800, 3600];
export const waitAfter = (failures: number): number =>
  WAIT_SECONDS[Math.min(failures, WAIT_SECONDS.length) - 1] ?? 3600;

/** A receiver that said "no" in a way that will not change (not a timeout, not "slow down") is not retried. */
export const permanent = (error: string | null): boolean =>
  !!error && (/^HTTP 4(?!08|29)\d\d/.test(error) || error === 'no recipients');

/** Queue notices; returns the ids of the rows (an already queued notice is left alone and not returned). */
export async function enqueue(
  q: Queryable,
  notices: Notice[],
): Promise<{ id: string; key: string }[]> {
  const out: { id: string; key: string }[] = [];
  for (const n of notices) {
    const r = await q.query(
      `INSERT INTO alert_outbox (dedup_key, org_id, rule_id, check_id, agent_id, state, reminder, since, channel, event)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (dedup_key) DO NOTHING RETURNING id::text`,
      [
        n.key,
        n.orgId,
        n.ruleId,
        n.checkId,
        n.agentId,
        n.state,
        n.reminder,
        n.since,
        JSON.stringify(n.channel),
        JSON.stringify(n.event),
      ],
    );
    if (r.rows[0]) out.push({ id: r.rows[0].id as string, key: n.key });
  }
  return out;
}

/** Replace what a queued notice will say (the full text is built after the state change is claimed). */
export async function setEvent(q: Queryable, id: string, event: AlertEvent): Promise<void> {
  await q.query(`UPDATE alert_outbox SET event = $2 WHERE id = $1 AND status = 'pending'`, [
    id,
    JSON.stringify(event),
  ]);
}

export interface Told {
  name: string;
  delivered: boolean;
  error: string | null;
}
interface Row {
  id: string;
  org_id: string;
  rule_id: string;
  check_id: string;
  agent_id: string;
  state: string;
  reminder: boolean;
  since: Date;
  channel: Channel & { name: string };
  event: AlertEvent;
  event_id: string | null;
  attempts: number;
}
export interface Sender {
  db: Db;
  cfg: Config;
  /** Without one, the guarded outbound fetch is used (what production runs with: the server builds no fetch of its own). */
  fetch?: FetchLike;
  mail?: Mailer;
}

/**
 * Deliver one queued notice, once. The row is leased for two minutes first, so two replicas (or this and the worker) never send the same
 * notice, and a process that dies mid-send leaves a row that comes due again by itself.
 */
export async function attempt(s: Sender, id: string): Promise<Told & { final: boolean }> {
  const leased = await s.db.query<Row>(
    `UPDATE alert_outbox SET next_attempt_at = now() + interval '2 minutes'
      WHERE id = $1 AND status = 'pending' AND next_attempt_at <= now()
      RETURNING id::text, org_id, rule_id, check_id, agent_id, state, reminder, since, channel, event, event_id::text, attempts`,
    [id],
  );
  const row = leased.rows[0];
  if (!row) return { name: '', delivered: false, error: 'being delivered elsewhere', final: false };
  const name = row.channel.name;
  // A notice that waited (a retry) is not sent when the alert has moved on since: no "firing" for a problem that is already resolved.
  if (row.attempts > 0) {
    const cur = (
      await s.db.query(
        `SELECT state, since FROM alert_state WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3`,
        [row.rule_id, row.check_id, row.agent_id],
      )
    ).rows[0] as { state: string; since: Date } | undefined;
    const newer = !!cur && new Date(cur.since).getTime() > new Date(row.since).getTime();
    const gone = row.state === 'firing' && cur?.state !== 'firing';
    if (newer || gone) {
      await s.db.query(
        `UPDATE alert_outbox SET status = 'superseded', last_error = 'the alert changed before this was sent' WHERE id = $1`,
        [id],
      );
      return {
        name,
        delivered: false,
        error: 'the alert changed before this was sent',
        final: true,
      };
    }
  }
  const r = await deliver(
    s.db,
    s.cfg,
    s.fetch ?? (outboundFetch as unknown as FetchLike),
    s.mail,
    { ...row.channel, org_id: row.org_id },
    row.event,
  );
  if (r.delivered) {
    await s.db.query(
      `UPDATE alert_outbox SET status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1`,
      [id],
    );
    if (row.state === 'firing' && !row.reminder)
      await s.db.query(
        `UPDATE alert_state SET last_notified = now() WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3 AND state = 'firing' AND last_notified IS NULL`,
        [row.rule_id, row.check_id, row.agent_id],
      );
    return { name, delivered: true, error: null, final: true };
  }
  const failures = row.attempts + 1;
  const dead = failures >= MAX_ATTEMPTS || permanent(r.error);
  await s.db.query(
    `UPDATE alert_outbox SET attempts = $2, last_error = $3, status = $4, next_attempt_at = now() + make_interval(secs => $5) WHERE id = $1`,
    [id, failures, r.error, dead ? 'dead' : 'pending', waitAfter(failures)],
  );
  return { name, delivered: false, error: r.error, final: dead };
}

/** Make the alert event say what the queue now knows (a retry that worked, or one that gave up). */
export async function reconcile(db: Db, eventId: string): Promise<void> {
  const { rows } = await db.query<{
    name: string;
    status: string;
    last_error: string | null;
    attempts: number;
  }>(
    `SELECT channel->>'name' AS name, status, last_error, attempts FROM alert_outbox WHERE event_id = $1 ORDER BY id`,
    [eventId],
  );
  if (!rows.length) return;
  const told: Told[] = rows.map((r) => ({
    name: r.name,
    delivered: r.status === 'sent',
    error:
      r.status === 'sent'
        ? null
        : r.status === 'dead'
          ? `${r.last_error ?? 'failed'} (gave up after ${r.attempts} tries)`
          : r.last_error,
  }));
  const error =
    told
      .filter((t) => t.error)
      .map((t) => (told.length > 1 ? `${t.name}: ${t.error}` : t.error))
      .join('; ') || null;
  await db.query(
    `UPDATE alert_events SET delivered = $2, delivery_error = $3, detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('told', $4::jsonb) WHERE id = $1`,
    [eventId, told.every((t) => t.delivered), error, JSON.stringify(told)],
  );
}

let sweptAt = 0;
/** Deliver what is due, and once an hour forget what was settled more than 14 days ago. */
export async function outboxTick(s: Sender, now = Date.now()): Promise<number> {
  const due = await s.db.query<{ id: string; event_id: string | null }>(
    `SELECT id::text, event_id::text FROM alert_outbox WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 50`,
  );
  let n = 0;
  for (const d of due.rows) {
    const r = await attempt(s, d.id);
    if (r.name || r.final) n++;
    if (d.event_id) await reconcile(s.db, d.event_id);
  }
  if (now - sweptAt > 3600_000) {
    sweptAt = now;
    await s.db.query(
      `DELETE FROM alert_outbox WHERE status <> 'pending' AND created_at < now() - interval '14 days'`,
    );
  }
  return n;
}
