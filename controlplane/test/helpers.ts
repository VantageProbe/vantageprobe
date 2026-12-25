import { connect, detectRls, migrate, type ScopedPool } from '../src/db';
import type { Config } from '../src/config';
import type { DnsLike } from '../src/ipinfo';
import { buildApp } from '../src/app';
import { bootstrap } from '../src/server';
import { judge } from '../src/alertjudge';
import type { Listener } from '../src/listener';
import type { Sender } from '../src/alertoutbox';
import { settled } from '../src/background';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** When set, the suite runs as this least-privileged login role (see freshDb). */
export const RUNTIME_ROLE = /^[a-z_][a-z0-9_]*$/.test(process.env.TEST_RUNTIME_ROLE ?? '')
  ? process.env.TEST_RUNTIME_ROLE
  : '';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgresql://pgtest@localhost:5544/cptest';

/** Starts a line for notifications and waits until it hears. Whoever listens on it is set up first; stop it when done. */
export async function up(line: Listener): Promise<void> {
  line.start();
  for (const end = Date.now() + 10_000; !line.live; await new Promise((r) => setTimeout(r, 10)))
    assert.ok(Date.now() < end, 'notifications from Postgres arrive');
}

export async function freshDb(): Promise<ScopedPool> {
  const pool = connect(TEST_DB);
  // The previous test's background writes (audit entries, alert deliveries) can still be finishing; a deadlock with them is retried, not a failure.
  for (let i = 0; ; i++) {
    try {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== '40P01' || i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 200 * (i + 1)));
    }
  }
  await migrate(pool);
  if (!RUNTIME_ROLE) return pool;
  // TEST_RUNTIME_ROLE=<name>: everything after the migrations runs as a plain login role that owns nothing, the way a production install
  // can (docs/operations.md, "Running as a least-privileged role"), so the whole suite shows what that role cannot do.
  await pool.query(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${RUNTIME_ROLE}') THEN CREATE ROLE ${RUNTIME_ROLE} LOGIN; END IF;
     END $$;
     GRANT vantageprobe_system TO ${RUNTIME_ROLE};
     GRANT vantageprobe_app TO ${RUNTIME_ROLE} WITH INHERIT FALSE, SET TRUE;
     GRANT CONNECT ON DATABASE ${new URL(TEST_DB).pathname.slice(1)} TO ${RUNTIME_ROLE};`,
  );
  await pool.end();
  const u = new URL(TEST_DB);
  u.username = RUNTIME_ROLE;
  u.password = '';
  const rt = connect(u.toString());
  await detectRls(rt);
  return rt;
}

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    port: 0,
    databaseUrl: TEST_DB,
    databaseAdminUrl: '',
    provisionRuntimeRole: false,
    artifactDir: fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-art-')),
    publicUrl: 'http://cp.test',
    authMode: 'basic',
    adminUser: 'admin',
    adminPassword: 'adminpass1',
    viewerUser: 'viewer',
    viewerPassword: 'viewerpass1',
    headerUser: 'x-forwarded-user',
    headerGroups: 'x-forwarded-groups',
    proxySecret: 'proxy-secret-for-tests',
    adminGroup: 'vantageprobe-admins',
    viewerGroup: '',
    teamGroupPrefix: '',
    bootstrapAgentToken: 'syn_testtoken_local',
    bootstrapTokenFile: '',
    bootstrapAgentName: 'local',
    bootstrapAgentSite: 'hq',
    seedDefaultCheck: false,
    selfMonitor: false,
    runRetentionDays: 90,
    artifactRetentionDays: 14,
    artifactKeepPassedDays: 2,
    maxRequestsPerRun: 3000,
    jobRetentionDays: 1,
    dbPoolMax: 20,
    dbStatementTimeoutMs: 0,
    rumRatePerMin: 300,
    rumSiteRatePerMin: 6000,
    rumRetentionDays: 14,
    outsideData: 'off',
    webhookBlockPrivate: false,
    trustedProxies: 'loopback,linklocal,uniquelocal',
    production: false,
    baselineCacheSeconds: 0,
    artifactMaxGb: 0,
    rollupRetentionDays: 1095,
    rollupDailyRetentionDays: 1825,
    endpointRetentionDays: 14,
    endpointDnsProbe: 'example.com',
    s3Endpoint: '',
    s3Bucket: '',
    s3AccessKey: '',
    s3SecretKey: '',
    s3Region: 'us-east-1',
    s3Prefix: 'evidence/',
    s3DirectUpload: false,
    s3PublicEndpoint: '',
    maxArtifactMb: 5,
    testsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-tests-')),
    testsRemote: '',
    smtpUrl: '',
    secretsKey: 'ab'.repeat(32),
    secretsLegacyRead: true,
    secretsKeyPrevious: '',
    kmsUrl: '',
    kmsKey: '',
    kmsMount: 'transit',
    kmsNamespace: '',
    kmsToken: '',
    secretsKeyWrapped: '',
    metricsToken: '',
    rlsRequired: false,
    deadmanUrl: '',
    deadmanIntervalSeconds: 60,
    deadmanMaxBacklogSeconds: 600,
    auditRetentionDays: 0,
    auditStreamUrl: '',
    auditStreamSecret: '',
    auditAnchorMinutes: 60,
    releaseBase: 'https://releases.test',
    apiRatePerMin: 0,
    agentRatePerMin: 0,
    publicRatePerMin: 0,
    smtpFrom: 'Test <t@test>',
    oidcIssuer: '',
    oidcClientId: '',
    oidcClientSecret: '',
    oidcScopes: 'openid profile email',
    oidcGroupsClaim: 'groups',
    oidcAdminGroup: '',
    oidcTeamGroupPrefix: '',
    oidcDefaultTeam: '',
    oidcDefaultRole: 'viewer',
    oidcAllowedDomains: [],
    oidcAutoCreate: true,
    oidcButton: 'Sign in with SSO',
    ...over,
  };
}

/** Documentation-range IPs mapped to private-use ASNs, so no real network is needed. */
export const fakeDns: DnsLike = {
  async txt(name) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\.origin\.asn\.cymru\.com$/.exec(name);
    if (m) {
      const ip = `${m[4]}.${m[3]}.${m[2]}.${m[1]}`;
      if (ip.startsWith('203.0.113.')) return ['64500 | 203.0.113.0/24 | ZZ | test | 2020-01-01'];
      if (ip.startsWith('198.51.100.')) return ['64501 | 198.51.100.0/24 | ZZ | test | 2020-01-01'];
      if (ip.startsWith('192.0.2.')) return ['64502 | 192.0.2.0/24 | ZZ | test | 2020-01-01'];
      throw new Error('NXDOMAIN');
    }
    const a = /^AS(\d+)\.asn\.cymru\.com$/.exec(name);
    if (a) return [`${a[1]} | ZZ | test | 2020-01-01 | TEST-NET-${a[1]}, ZZ`];
    throw new Error('NXDOMAIN');
  },
  async reverse(ip) {
    if (ip === '203.0.113.1') return ['core1.isp-a.example'];
    if (ip === '198.51.100.7') return ['edge7.transit-b.example'];
    throw new Error('ENOTFOUND');
  },
};

export const basic = (u: string, p: string) => ({
  authorization: 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64'),
});
export const ADMIN = basic('admin', 'adminpass1');
export const VIEWER = basic('viewer', 'viewerpass1');
export const form = { 'content-type': 'application/x-www-form-urlencoded' };
export const enc = (o: Record<string, string | string[]>) =>
  new URLSearchParams(
    Object.entries(o).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
  ).toString();

export async function makeApp(
  over: Partial<Config> = {},
  fetchFn?: Parameters<typeof buildApp>[0]['fetch'],
  mail?: Parameters<typeof buildApp>[0]['mail'],
  extra: Partial<Parameters<typeof buildApp>[0]> = {},
) {
  const db = await freshDb();
  const cfg = testConfig(over);
  await bootstrap(db, cfg);
  const app = buildApp({ db, cfg, dns: fakeDns, fetch: fetchFn, mail, ...extra });
  await app.ready();
  const inject = app.inject.bind(app) as (o: unknown) => ReturnType<typeof app.inject>;
  // What a request leaves going on in the background (alert notices, workflows) is over when a test looks at the outcome.
  const settledInject = async (o: unknown) => {
    const r = await inject(o);
    await settled();
    return r;
  };
  app.inject = settledInject as unknown as typeof app.inject;
  return {
    app,
    /** The same without waiting for that. */
    injectNow: inject as typeof app.inject,
    db,
    cfg,
    close: async () => {
      await app.close();
      await db.end();
    },
  };
}

/** What a timer does, together with what it leaves going on in the background. */
export async function done<T>(work: Promise<T>): Promise<T> {
  const r = await work;
  await settled();
  return r;
}

/** Has the alert rules look at what is stored for a check on an agent, and waits until everybody has been told. */
export async function lookAtRules(s: Sender, checkId: string, agentId: string): Promise<void> {
  const { rows } = await s.db.query('SELECT org_id FROM checks WHERE id = $1', [checkId]);
  const missed = await judge(s, rows[0].org_id, [{ checkId, agentId }]);
  assert.equal(missed.size, 0, 'the rules could be looked at');
  await settled();
}

// ---- shared helpers for flows that need real jobs ----
import { scheduleTick } from '../src/scheduler';
export type TestCtx = Awaited<ReturnType<typeof makeApp>>;
export const AGENT_AUTH = { authorization: 'Bearer syn_testtoken_local' };
const leasedByCtx = new WeakMap<object, { job_id: number; check: { slug: string } }[]>();

export async function addCheckVia(ctx: TestCtx, fields: Record<string, string>): Promise<string> {
  const r = await ctx.app.inject({
    method: 'POST',
    url: '/checks',
    headers: { ...ADMIN, ...form },
    payload: enc({
      name: 'X',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '30',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
      ...fields,
    }),
  });
  if (r.statusCode !== 302) throw new Error('addCheck failed: ' + r.body.slice(0, 200));
  return r.headers.location as string;
}

/** Make the scheduler create a job for `slug`, lease it as the test agent, and post a result for it. */
/**
 * Leases jobs until one for `slug` is in `cache`. An agent is handed one browser check at a time, so when the wanted one is not among
 * the leased ones, the browser jobs held by others (leased, never reported) are let go so it can start; they come back when next due.
 */
export async function leaseUntil(
  ctx: TestCtx,
  cache: { job_id: number; check: { slug: string; type?: string } }[],
  slug: string,
): Promise<number> {
  const turn: string[] = []; // the checks that already had their turn this call: the others go first
  for (let round = 0; round < 8; round++) {
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
    );
    if (turn.length)
      await ctx.db.query(
        `UPDATE pair_last SET next_due = now() + interval '1 hour' WHERE check_id IN (SELECT id FROM checks WHERE slug = ANY($1))`,
        [turn],
      );
    await scheduleTick(ctx.db);
    for (let i = 0; i < 20; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      cache.push(r.json());
    }
    const idx = cache.findIndex((j) => j.check.slug === slug);
    if (idx >= 0) return idx;
    const heldJobs = cache.filter((j) => j.check.type === 'browser');
    const held = heldJobs.map((j) => j.job_id);
    turn.push(...heldJobs.map((j) => j.check.slug));
    if (!held.length) break;
    await ctx.db.query(
      `UPDATE jobs SET status = 'expired', finished_at = now() WHERE id = ANY($1::bigint[])`,
      [held],
    );
    for (const j of cache.splice(0)) if (!held.includes(j.job_id)) cache.push(j);
  }
  return -1;
}

export async function runCheck(
  ctx: TestCtx,
  slug: string,
  result: Record<string, unknown> = {},
): Promise<string> {
  const cache = leasedByCtx.get(ctx) ?? [];
  leasedByCtx.set(ctx, cache);
  const idx = await leaseUntil(ctx, cache, slug);
  if (idx < 0) throw new Error('no job for ' + slug);
  const [job] = cache.splice(idx, 1);
  const post = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent/results',
    headers: AGENT_AUTH,
    payload: {
      job_id: job.job_id,
      status: 'passed',
      started_at: new Date().toISOString(),
      duration_ms: 200,
      ...result,
    },
  });
  if (post.statusCode !== 200) throw new Error('post failed: ' + post.body);
  return `job-${job.job_id}`;
}

/** A run's page. A browser run is looked at in its check's transaction view, so its address leads there: this follows it. */
export async function runPage(
  app: { inject: TestCtx['app']['inject'] },
  uid: string,
  headers: Record<string, string> = ADMIN,
) {
  const r = await app.inject({ method: 'GET', url: `/runs/${uid}`, headers });
  return r.statusCode === 302 && r.headers.location
    ? app.inject({ method: 'GET', url: String(r.headers.location).split('#')[0], headers })
    : r;
}

/** Runs SQL as the schema owner, for a test that replays a migration even when the suite runs as the least-privileged role (TEST_RUNTIME_ROLE). */
export async function asOwner(sql: string): Promise<void> {
  const owner = connect(TEST_DB, 1);
  try {
    await owner.query(sql);
  } finally {
    await owner.end();
  }
}
