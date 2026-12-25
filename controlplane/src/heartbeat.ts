import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Sender } from './alertoutbox';
import { cut } from './bulk';
import { asSystem, inTransaction, type Db } from './db';
import type { Deps } from './ingest';
import { ACTIVE_NOW } from './maintenance';
import { evaluate, type Judged } from './pendingeval';
import { RateLimiter, limited } from './ratelimit';
import { systemAgent } from './systemagent';

/**
 * Heartbeat checks turn the usual direction around: your job calls VantageProbe. The check has a secret
 * URL (/ping/<token>); each call is
 * a passing run, /start marks when the job began (so its duration is recorded), and /fail is an
 * immediate failure with a message.
 * When no call arrives within the interval plus a grace period, a failed run is recorded, so the
 * ordinary alert rules, SLOs and
 * status pages work on it unchanged. One missed interval is one failed run, so "fails 3 times in a
 * row" means three missed periods.
 */
export const PING_PREFIX = 'hb_';
export const newPingToken = () => PING_PREFIX + randomBytes(18).toString('base64url');
const GRACE_DEFAULT = 60;

/** A result that no agent reports: the server found it out by itself. */
export interface Note {
  check: string;
  org: string;
  status: 'passed' | 'failed';
  error: string | null;
  durationMs: number | null;
}
type Stored = Judged & { org: string };

/** Stores such results as runs of the hidden agent of each team. */
async function store(client: Pick<Db, 'query'>, notes: Note[], suite: string): Promise<Stored[]> {
  for (const org of new Set(notes.map((n) => n.org))) await systemAgent(client, org); // there from now on, if it was not
  const { rows } = await client.query<Stored>(
    `INSERT INTO runs (uid, run_id, ts, org_id, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, suite, target, project, status, raw_status, error, duration_ms, maintenance, extra)
     SELECT n.uid, n.uid, now(), c.org_id, c.id, a.id, 'heartbeat', '', c.slug, c.name, $6, '', 'heartbeat', n.status, n.status, n.error, n.ms,
            EXISTS (SELECT 1 FROM maintenance_windows w WHERE w.org_id = c.org_id AND (w.check_id IS NULL OR w.check_id = c.id) AND (w.agent_id IS NULL OR w.agent_id = a.id) AND ${ACTIVE_NOW}),
            '{"data": {"heartbeat": true}}'
       FROM unnest($1::text[], $2::uuid[], $3::text[], $4::text[], $5::int[]) AS n(uid, check_id, status, error, ms)
       JOIN checks c ON c.id = n.check_id JOIN agents a ON a.org_id = c.org_id AND a.system
     RETURNING uid, org_id AS org, check_id AS "checkId", agent_uuid AS "agentId",
               jsonb_build_object('status', status, 'duration_ms', duration_ms, 'dest_loss_pct', NULL, 'error', error, 'suite', suite, 'data', NULL) AS latest`,
    [
      notes.map(() => `hb-${randomBytes(9).toString('base64url')}`),
      notes.map((n) => n.check),
      notes.map((n) => n.status),
      notes.map((n) => n.error && cut(n.error, 1000)),
      notes.map((n) => n.durationMs && Math.round(n.durationMs)),
      suite,
    ],
  );
  return rows;
}

/** Has the alert rules look at them. That they could not is no reason to fail the call or the sweep that made them. */
async function look(s: Sender, runs: Stored[]): Promise<void> {
  await Promise.all(
    [...new Set(runs.map((r) => r.org))].map((org) =>
      evaluate(
        s,
        org,
        runs.filter((r) => r.org === org),
      ).catch((e) => console.error('alert rules not looked at:', (e as Error).message)),
    ),
  );
}

/** Stores results that no agent reports, and has the alert rules look at them. */
export async function record(s: Sender, notes: Note[], suite: string): Promise<void> {
  await look(s, await store(s.db, notes, suite));
}

const SUITE = 'heartbeat';

export type PingKind = 'ok' | 'start' | 'fail';

/** One call to a ping URL. Returns what to answer. */
export async function ping(
  s: Sender,
  token: string,
  kind: PingKind,
  message: string,
): Promise<{ code: number; body: Record<string, unknown> }> {
  const c = (
    await s.db.query<{ id: string; org_id: string; enabled: boolean; took: number | null }>(
      `SELECT id, org_id, enabled, CASE WHEN hb_started_at > now() - interval '1 day' THEN (extract(epoch FROM now() - hb_started_at) * 1000)::int END AS took
         FROM checks WHERE ping_token = $1 AND type = 'heartbeat'`,
      [token],
    )
  ).rows[0];
  if (!c) return { code: 404, body: { error: 'unknown ping address' } };
  if (!c.enabled) return { code: 200, body: { ok: true, ignored: 'this check is paused' } };
  if (kind === 'start') {
    await s.db.query('UPDATE checks SET hb_started_at = now() WHERE id = $1', [c.id]);
    return { code: 200, body: { ok: true, started: true } };
  }
  const note: Note = {
    check: c.id,
    org: c.org_id,
    status: kind === 'fail' ? 'failed' : 'passed',
    error: kind === 'fail' ? message.trim() || 'The job reported a failure' : null,
    durationMs: c.took,
  };
  const runs = await inTransaction(s.db, async (client) => {
    await client.query(
      'UPDATE checks SET hb_last_ping = now(), hb_started_at = NULL WHERE id = $1',
      [c.id],
    );
    return store(client, [note], SUITE);
  });
  await look(s, runs);
  return { code: 200, body: { ok: true, run: runs[0]?.uid } };
}

const every = (seconds: number): string =>
  seconds < 120 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;
const ago = (seconds: number): string =>
  seconds < 7200 ? every(seconds) : `${Math.round(seconds / 3600)} hours`;

/** Records one failed run for each heartbeat whose expected call is overdue (at most one per interval). Returns how many. */
export async function missTick(s: Sender): Promise<number> {
  const runs = await inTransaction(s.db, async (client) => {
    // whoever sets the time of the miss records it, so two servers never both do
    const { rows } = await client.query<{
      check: string;
      org: string;
      interval: number;
      quiet: number;
    }>(
      `UPDATE checks SET hb_last_miss = now() WHERE id IN (
         SELECT id FROM checks WHERE type = 'heartbeat' AND enabled
            AND now() > COALESCE(hb_last_ping, created_at) + make_interval(secs => interval_seconds + COALESCE((config->>'grace_seconds')::int, $1))
            AND (hb_last_miss IS NULL OR hb_last_miss < now() - make_interval(secs => interval_seconds))
          ORDER BY id FOR NO KEY UPDATE SKIP LOCKED)
       RETURNING id AS "check", org_id AS org, interval_seconds AS "interval", extract(epoch FROM now() - COALESCE(hb_last_ping, created_at))::int AS quiet`,
      [GRACE_DEFAULT],
    );
    const missed = rows.map(
      (c): Note => ({
        ...c,
        status: 'failed',
        error: `No ping received for ${ago(c.quiet)} (expected every ${every(c.interval)}, plus a grace period)`,
        durationMs: null,
      }),
    );
    return missed.length ? store(client, missed, SUITE) : [];
  });
  await look(s, runs);
  return runs.length;
}

/** The public ping routes: GET, POST or HEAD /ping/<token>, /ping/<token>/start and /ping/<token>/fail. */
export function registerHeartbeats(app: FastifyInstance, deps: Deps): void {
  const limit = new RateLimiter(Math.max(deps.cfg.publicRatePerMin, 600));
  const handle =
    (kind: PingKind) =>
    async (
      req: { params: unknown; ip: string; method: string; body?: unknown; query: unknown },
      reply: FastifyReply,
    ) => {
      const token = String((req.params as { token: string }).token);
      if (limited(limit, `hb:${req.ip}`, reply)) return reply;
      const q = req.query as Record<string, unknown>;
      const body = typeof req.body === 'string' ? req.body : '';
      const message = String(q.msg ?? q.message ?? body).slice(0, 500);
      const r = await asSystem(() => ping(deps, token, kind, message));
      return reply.code(r.code).header('cache-control', 'no-store').send(r.body);
    };
  for (const [suffix, kind] of [
    ['', 'ok'],
    ['/start', 'start'],
    ['/fail', 'fail'],
  ] as const) {
    for (const method of ['GET', 'POST'] as const)
      app.route({ method, url: `/ping/:token${suffix}`, handler: handle(kind) as never });
  }
}
