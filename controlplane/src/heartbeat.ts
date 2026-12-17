import { outboundFetch } from './destinations';
import { randomBytes, createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { asSystem } from './db';
import type { Db } from './db';
import type { Deps } from './ingest';
import { evaluateAlerts, type FetchLike } from './alerts';
import { activeWindow } from './maintenance';
import { RateLimiter, limited } from './ratelimit';
import { evaluateSlos } from './slo';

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

/** The hidden agent that owns a team's heartbeat results. */
export async function systemAgent(db: Db, orgId: string): Promise<{ id: string; name: string }> {
  const have = (await db.query('SELECT id, name FROM agents WHERE org_id = $1 AND system', [orgId]))
    .rows[0];
  if (have) return have;
  const slug =
    (await db.query('SELECT slug FROM orgs WHERE id = $1', [orgId])).rows[0]?.slug ??
    orgId.slice(0, 8);
  const name = `heartbeat@${slug}`;
  const r = await db.query(
    `INSERT INTO agents (name, site, token_hash, enabled, system, org_id) VALUES ($1, '', $2, false, true, $3) ON CONFLICT (name) DO UPDATE SET system = true RETURNING id, name`,
    [name, createHash('sha256').update(randomBytes(32)).digest('hex'), orgId],
  );
  return r.rows[0];
}

export interface Hb {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  enabled: boolean;
  interval_seconds: number;
  config: { grace_seconds?: number };
  hb_started_at: Date | null;
}

export async function record(
  deps: Deps,
  c: Hb,
  status: 'passed' | 'failed',
  error: string | null,
  durationMs: number | null,
  suite = 'heartbeat',
): Promise<string> {
  const { db } = deps;
  const sys = await systemAgent(db, c.org_id);
  const uid = `hb-${randomBytes(9).toString('base64url')}`;
  const inMaintenance = !!(await activeWindow(db, c.id, sys.id));
  await db.query(
    `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, suite, target, project, status, raw_status, error, duration_ms, maintenance, extra)
     VALUES ($1,$1,now(),$2,$3,'heartbeat','',$4,$5,$11,'','heartbeat',$6,$6,$7,$8,$9,$10)`,
    [
      uid,
      c.id,
      sys.id,
      c.slug,
      c.name,
      status,
      error?.slice(0, 1000) ?? null,
      durationMs,
      inMaintenance,
      JSON.stringify({ data: { heartbeat: true } }),
      suite,
    ],
  );
  try {
    await evaluateAlerts(
      db,
      deps.cfg,
      { checkId: c.id, checkSlug: c.slug, agentId: sys.id, agentName: 'heartbeat', runUid: uid },
      deps.fetch,
      deps.mail,
    );
  } catch (e) {
    console.error('alert evaluation failed:', (e as Error).message);
  }
  try {
    await evaluateSlos(db, deps.cfg, c.id, (deps.fetch ?? outboundFetch) as FetchLike, deps.mail);
  } catch (e) {
    console.error('slo evaluation failed:', (e as Error).message);
  }
  return uid;
}

export type PingKind = 'ok' | 'start' | 'fail';

/** One call to a ping URL. Returns what to answer. */
export async function ping(
  deps: Deps,
  token: string,
  kind: PingKind,
  message: string,
): Promise<{ code: number; body: Record<string, unknown> }> {
  const { db } = deps;
  const c = (
    await db.query<Hb>(
      `SELECT id, org_id, slug, name, enabled, interval_seconds, config, hb_started_at FROM checks WHERE ping_token = $1 AND type = 'heartbeat'`,
      [token],
    )
  ).rows[0];
  if (!c) return { code: 404, body: { error: 'unknown ping address' } };
  if (!c.enabled) return { code: 200, body: { ok: true, ignored: 'this check is paused' } };
  if (kind === 'start') {
    await db.query('UPDATE checks SET hb_started_at = now() WHERE id = $1', [c.id]);
    return { code: 200, body: { ok: true, started: true } };
  }
  const took =
    c.hb_started_at && Date.now() - new Date(c.hb_started_at).getTime() < 86400_000
      ? Date.now() - new Date(c.hb_started_at).getTime()
      : null;
  await db.query('UPDATE checks SET hb_last_ping = now(), hb_started_at = NULL WHERE id = $1', [
    c.id,
  ]);
  const uid = await record(
    deps,
    c,
    kind === 'fail' ? 'failed' : 'passed',
    kind === 'fail' ? message.trim() || 'The job reported a failure' : null,
    took,
  );
  return { code: 200, body: { ok: true, run: uid } };
}

/** Records one failed run for each heartbeat whose expected call is overdue (at most one per interval). Returns how many. */
export async function missTick(deps: Deps): Promise<number> {
  const { db } = deps;
  const due = (
    await db.query<Hb & { last: Date }>(
      `SELECT id, org_id, slug, name, enabled, interval_seconds, config, hb_started_at, COALESCE(hb_last_ping, created_at) AS last
     FROM checks WHERE type = 'heartbeat' AND enabled
       AND now() > COALESCE(hb_last_ping, created_at) + make_interval(secs => interval_seconds + COALESCE((config->>'grace_seconds')::int, $1))
       AND (hb_last_miss IS NULL OR hb_last_miss < now() - make_interval(secs => interval_seconds))`,
      [GRACE_DEFAULT],
    )
  ).rows;
  for (const c of due) {
    const claimed = await db.query(
      'UPDATE checks SET hb_last_miss = now() WHERE id = $1 AND (hb_last_miss IS NULL OR hb_last_miss < now() - make_interval(secs => interval_seconds)) RETURNING id',
      [c.id],
    );
    if (!claimed.rowCount) continue; // another replica got there first
    const ago = Math.round((Date.now() - new Date(c.last).getTime()) / 1000);
    await record(
      deps,
      c,
      'failed',
      `No ping received for ${ago < 120 ? `${ago} seconds` : ago < 7200 ? `${Math.round(ago / 60)} minutes` : `${Math.round(ago / 3600)} hours`} (expected every ${c.interval_seconds < 120 ? `${c.interval_seconds} seconds` : `${Math.round(c.interval_seconds / 60)} minutes`}, plus a grace period)`,
      null,
    );
  }
  return due.length;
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
