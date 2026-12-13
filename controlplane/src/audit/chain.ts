/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Db } from '../db';
import type { Change } from '../auditsnap';

export type ActorType = 'user' | 'token' | 'scim' | 'sso' | 'system' | 'anonymous';
export type Outcome = 'success' | 'denied' | 'failed';

export interface AuditEvent {
  org?: { id: string; name: string } | null;
  actor: string;
  actorType?: ActorType;
  action: string;
  target?: string | null;
  detail?: string | null;
  ip?: string;
  outcome?: Outcome;
  resource?: { type?: string | null; id?: string | null; name?: string | null };
  changes?: Change[] | null;
  before?: unknown;
  after?: unknown;
  submitted?: unknown;
  /** The request the event came from: its address, browser, id, method, path and status are filled in from it. */
  req?: FastifyRequest;
  status?: number;
}

// ---- the chain ----

/** JSON with sorted keys, so the same data always gives the same text (jsonb does not keep key order). */
export function canonical(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

interface Hashed {
  ts: Date;
  org_id: string | null;
  actor: string;
  actor_type: string;
  action: string;
  outcome: string;
  resource_type: string | null;
  resource_id: string | null;
  resource_name: string | null;
  target: string | null;
  detail: string | null;
  ip: string | null;
  changes: unknown;
  before: unknown;
  after: unknown;
  submitted: unknown;
  method: string | null;
  path: string | null;
  status: number | null;
  request_id: string | null;
  user_agent: string | null;
}
export function rowHash(prev: string | null, r: Hashed): string {
  return createHash('sha256')
    .update(
      canonical([
        prev ?? '',
        r.ts.toISOString(),
        r.org_id,
        r.actor,
        r.actor_type,
        r.action,
        r.outcome,
        r.resource_type,
        r.resource_id,
        r.resource_name,
        r.target,
        r.detail,
        r.ip,
        r.changes,
        r.before,
        r.after,
        r.submitted,
        r.method,
        r.path,
        r.status,
        r.request_id,
        r.user_agent,
      ]),
    )
    .digest('hex');
}

// Advisory lock numbers in use: 727274 migrations (db.ts), 727275 leader election (leader.ts),
// 727276 this chain. They must stay different.
const LOCK = 727276;
const cut = (v: unknown, n: number) =>
  v === undefined || v === null ? null : String(v).slice(0, n);
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

const writing = new Set<Promise<void>>();
/** Called after each event is committed (the audit stream uses it to send without waiting for its next tick). */
export const auditListeners = new Set<() => void>();

/** Appends an event to the log, chained to the one before it. Never throws: a failure to log is reported on the console, not to the person. */
export function auditWrite(db: Db, e: AuditEvent): Promise<void> {
  const p = appendEvent(db, e).finally(() => writing.delete(p));
  writing.add(p);
  return p;
}

/** Resolves once every event being written has been written. Most events are written after the response has gone out, so
 *  whatever reads the log right after a request (a test, a shutdown) waits for this first. */
export async function auditSettled(): Promise<void> {
  while (writing.size) await Promise.allSettled([...writing]);
}

async function appendEvent(db: Db, e: AuditEvent): Promise<void> {
  try {
    const r = e.req;
    const row: Hashed = {
      ts: new Date(),
      org_id: e.org?.id ?? null,
      actor: e.actor.slice(0, 120),
      actor_type: e.actorType ?? 'user',
      action: e.action.slice(0, 120),
      outcome: e.outcome ?? 'success',
      resource_type: cut(e.resource?.type, 40),
      resource_id: cut(e.resource?.id, 120),
      resource_name: cut(e.resource?.name, 200),
      target: cut(e.target, 200),
      detail: cut(e.detail, 500),
      ip: e.ip ?? r?.ip ?? null,
      changes: e.changes?.length ? e.changes : null,
      before: e.before ?? null,
      after: e.after ?? null,
      submitted: e.submitted ?? null,
      method: r ? r.method : null,
      path: r ? r.url.split('?')[0].slice(0, 300) : null,
      status: e.status ?? null,
      request_id: r ? cut(r.id, 60) : null,
      user_agent: r ? cut(r.headers['user-agent'], 300) : null,
    };
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL lock_timeout = '5s'"); // a stuck lock must cost one event, never hang the request that caused it
      await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
      const prev =
        (
          await c.query(
            'SELECT hash FROM audit_log WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1',
          )
        ).rows[0]?.hash ?? null;
      const hash = rowHash(prev, row);
      await c.query(
        `INSERT INTO audit_log (ts, org_id, org_name, actor, actor_type, action, target, detail, ip, outcome, resource_type, resource_id, resource_name, changes, before, after, submitted, method, path, status, request_id, user_agent, prev_hash, hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
        [
          row.ts,
          row.org_id,
          e.org?.name ?? null,
          row.actor,
          row.actor_type,
          row.action,
          row.target,
          row.detail,
          row.ip,
          row.outcome,
          row.resource_type,
          row.resource_id,
          row.resource_name,
          json(row.changes),
          json(row.before),
          json(row.after),
          json(row.submitted),
          row.method,
          row.path,
          row.status,
          row.request_id,
          row.user_agent,
          prev,
          hash,
        ],
      );
      await c.query('COMMIT');
      for (const f of auditListeners) f();
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  } catch (err) {
    console.error('audit:', (err as Error).message);
  }
}

export interface ChainReport {
  ok: boolean;
  checked: number;
  head: string | null;
  since: number | null;
  /** The id of the head event. */
  headId?: number;
  brokenAt?: { id: number; reason: string };
}

/**
 * Recomputes the chain: every row must match its own hash and point at the hash of the row before it. From the first hashed
 * row, or, given `from`, from a head kept somewhere else (an anchor): the event with that id must still have that hash, and
 * every event after it must follow from it. `upTo` stops at that id (an anchor is taken of a head that was just verified).
 */
export async function verifyChain(
  db: Db,
  opts: { from?: { id: number; hash: string }; upTo?: number } = {},
): Promise<ChainReport> {
  let last: string | null = null;
  let checked = 0;
  let cursor = 0;
  let first: number | null = null;
  const from = opts.from;
  if (from) {
    const r = (
      await db.query<{ hash: string | null }>('SELECT hash FROM audit_log WHERE id = $1', [from.id])
    ).rows[0];
    if (!r)
      return {
        ok: false,
        checked: 0,
        head: null,
        since: from.id,
        brokenAt: {
          id: from.id,
          reason:
            'this event is no longer in the log: it was removed, or audit retention deleted it',
        },
      };
    if (r.hash !== from.hash)
      return {
        ok: false,
        checked: 0,
        head: null,
        since: from.id,
        brokenAt: {
          id: from.id,
          reason: 'this event does not have the hash kept for it: it was changed',
        },
      };
    last = from.hash;
    cursor = from.id;
    first = from.id;
  }
  for (;;) {
    const { rows } = await db.query(
      `SELECT * FROM audit_log WHERE id > $1 AND hash IS NOT NULL ${opts.upTo !== undefined ? 'AND id <= $2' : ''} ORDER BY id LIMIT 2000`,
      opts.upTo !== undefined ? [cursor, opts.upTo] : [cursor],
    );
    if (!rows.length) break;
    for (const r of rows) {
      first ??= Number(r.id);
      if ((checked > 0 || from) && r.prev_hash !== last)
        return {
          ok: false,
          checked,
          head: last,
          since: first,
          brokenAt: {
            id: Number(r.id),
            reason: 'the event before this one was removed or altered',
          },
        };
      const h = rowHash(r.prev_hash, {
        ts: r.ts,
        org_id: r.org_id,
        actor: r.actor,
        actor_type: r.actor_type,
        action: r.action,
        outcome: r.outcome,
        resource_type: r.resource_type,
        resource_id: r.resource_id,
        resource_name: r.resource_name,
        target: r.target,
        detail: r.detail,
        ip: r.ip,
        changes: r.changes,
        before: r.before,
        after: r.after,
        submitted: r.submitted,
        method: r.method,
        path: r.path,
        status: r.status,
        request_id: r.request_id,
        user_agent: r.user_agent,
      });
      if (h !== r.hash)
        return {
          ok: false,
          checked,
          head: last,
          since: first,
          brokenAt: { id: Number(r.id), reason: 'this event was changed after it was written' },
        };
      last = r.hash;
      checked++;
      cursor = Number(r.id);
    }
  }
  return {
    ok: true,
    checked,
    head: last,
    since: first,
    ...(from || checked ? { headId: cursor } : {}),
  };
}
