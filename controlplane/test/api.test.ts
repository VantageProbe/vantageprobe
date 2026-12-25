import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { ADMIN, enc, form, makeApp } from './helpers';
import { expireTick, retentionTick, scheduleTick } from '../src/scheduler';
import { assertHas } from './dom';

type Ctx = Awaited<ReturnType<typeof makeApp>>;
const TOKEN = 'syn_testtoken_local';
const auth = { authorization: `Bearer ${TOKEN}` };

async function tarBuffer(
  dir: string,
  entries: string[],
  opts: Record<string, unknown> = {},
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const s = tar.c({ gzip: true, cwd: dir, portable: true, ...opts }, entries);
  for await (const c of s as unknown as AsyncIterable<Buffer>) chunks.push(c);
  return Buffer.concat(chunks);
}

async function lease(ctx: Ctx, slug?: string) {
  for (let i = 0; i < 20; i++) {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: auth,
    });
    if (r.statusCode === 204) return null;
    assert.equal(r.statusCode, 200);
    if (!slug || r.json().check.slug === slug) return r.json();
  }
  return null;
}

async function dispatch(ctx: Ctx, slug: string, result: Record<string, unknown> = {}) {
  await ctx.db.query(
    `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
  );
  await scheduleTick(ctx.db);
  const job = await lease(ctx, slug);
  assert.ok(job, `no job leased for ${slug}`);
  const post = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent/results',
    headers: auth,
    payload: {
      job_id: job.job_id,
      status: 'passed',
      started_at: new Date().toISOString(),
      duration_ms: 120,
      ...result,
    },
  });
  return { job, post };
}

async function addCheck(ctx: Ctx, fields: Record<string, string | string[]>) {
  const r = await ctx.app.inject({
    method: 'POST',
    url: '/checks',
    headers: { ...ADMIN, ...form },
    payload: enc({
      name: 'Example',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '30',
      timeout_seconds: '20',
      enabled: 'on',
      all_agents: 'on',
      ...fields,
    }),
  });
  return r;
}

describe('agent API and scheduler', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('rejects missing or wrong agent tokens', async () => {
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/agent/jobs/next' })).statusCode,
      401,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/v1/agent/jobs/next',
          headers: { authorization: 'Bearer nope' },
        })
      ).statusCode,
      401,
    );
  });

  it('heartbeat records version and browser capability', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: auth,
      payload: { version: '0.2.0', hostname: 'h1', browser: true },
    });
    assert.equal(r.statusCode, 200);
    const a = (
      await ctx.db.query(
        `SELECT version, hostname, browser, last_seen IS NOT NULL AS seen FROM agents WHERE name = 'local'`,
      )
    ).rows[0];
    assert.deepEqual(a, { version: '0.2.0', hostname: 'h1', browser: true, seen: true });
  });

  it('creates checks from the UI form and validates input', async () => {
    const ok = await addCheck(ctx, { name: 'Example Site', slug: '' });
    assert.equal(ok.statusCode, 302);
    const row = (
      await ctx.db.query(`SELECT slug, interval_seconds, all_agents, config FROM checks`)
    ).rows[0];
    assert.equal(row.slug, 'example-site');
    assert.equal(row.interval_seconds, 30);
    assert.equal(
      addCheck && (await addCheck(ctx, { interval_seconds: '5', name: 'x' })).statusCode,
      400,
    );
    assert.equal((await addCheck(ctx, { target: 'ftp://nope', name: 'y' })).statusCode, 400);
    assert.equal(
      (await addCheck(ctx, { name: 'dupe', slug: 'example-site' })).statusCode,
      400,
      'duplicate slug',
    );
    assert.equal(
      (await addCheck(ctx, { name: 'b', type: 'browser', target: 'https://x.test' })).statusCode,
      400,
      'browser needs a spec',
    );
    assert.equal(
      (
        await addCheck(ctx, {
          name: 'b2',
          type: 'browser',
          target: 'https://x.test',
          cfg_spec: '../../etc/passwd',
        })
      ).statusCode,
      400,
    );
  });

  it('schedules, leases once, and respects the per-check interval', async () => {
    await scheduleTick(ctx.db);
    const job = await lease(ctx);
    assert.ok(job);
    assert.equal(job.check.slug, 'example-site');
    assert.equal(job.check.type, 'http');
    assert.equal(job.check.timeout_seconds, 20);
    assert.equal(await lease(ctx), null, 'job is leased only once');
    const n = (await ctx.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n;
    await scheduleTick(ctx.db);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n,
      n,
      'no duplicate while open',
    );
  });

  it('long-poll returns as soon as a job appears', async () => {
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '1 hour'`,
    );
    setTimeout(() => {
      void scheduleTick(ctx.db);
    }, 400);
    const t0 = Date.now();
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=10',
      headers: auth,
    });
    assert.equal(r.statusCode, 200);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`);
  });

  it('stores results, steps and page performance; rejects duplicates and other agents', async () => {
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '1 hour'`,
    );
    const { job, post } = await dispatch(ctx, 'example-site', {
      steps: { dns: 3, connect: 10, ttfb: 50, total: 120 },
      navigation: { home: { ttfbMs: 40, lcpMs: 900, loadMs: 1200 } },
      network: { requests: 12, failed: [], httpErrors: [{ url: 'https://x/y', status: 500 }] },
      console: { errors: ['boom'], pageErrors: [] },
    });
    assert.equal(post.statusCode, 200, post.body);
    const run = (await ctx.db.query('SELECT * FROM runs WHERE job_id = $1', [job.job_id])).rows[0];
    assert.equal(run.status, 'passed');
    assert.equal(run.test_id, 'example-site');
    assert.equal(run.agent_id, 'local');
    assert.equal(run.request_count, 12);
    assert.equal(run.http_errors, 1);
    assert.equal(run.console_errors, 1);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM run_steps WHERE run_uid = $1', [run.uid]))
        .rows[0].n,
      4,
    );
    assert.equal(
      (await ctx.db.query('SELECT lcp_ms FROM page_perf WHERE run_uid = $1', [run.uid])).rows[0]
        .lcp_ms,
      900,
    );

    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: auth,
      payload: { job_id: job.job_id, status: 'passed', started_at: new Date().toISOString() },
    });
    assert.deepEqual([dup.statusCode, dup.json()], [200, { ok: true, uid: run.uid }], dup.body);
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: auth,
      payload: { job_id: 99999, status: 'passed', started_at: new Date().toISOString() },
    });
    assert.equal(bad.statusCode, 404);
    const invalid = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: auth,
      payload: { job_id: job.job_id, status: 'weird', started_at: 'x' },
    });
    assert.equal(invalid.statusCode, 400);
  });

  it('only accepts results for jobs that belong to the calling agent', async () => {
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash) VALUES ('other', 'x', encode(sha256('syn_other'::bytea), 'hex'))`,
    );
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '1 hour'`,
    );
    await scheduleTick(ctx.db);
    const job = await lease(ctx, 'example-site');
    assert.ok(job);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: { authorization: 'Bearer syn_other' },
      payload: { job_id: job.job_id, status: 'passed', started_at: new Date().toISOString() },
    });
    assert.equal(r.statusCode, 404);
  });

  it('expires jobs of dead agents so scheduling resumes', async () => {
    await ctx.db.query(
      `UPDATE jobs SET status = 'leased', lease_expires = now() - interval '1 second' WHERE status IN ('pending','leased')`,
    );
    await expireTick(ctx.db);
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM jobs WHERE status IN ('pending','leased')`,
        )
      ).rows[0].n,
      0,
    );
  });

  it('a disabled agent gets no jobs', async () => {
    await ctx.db.query(`UPDATE agents SET enabled = false WHERE name = 'local'`);
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: auth,
    });
    assert.equal(r.statusCode, 403);
    await ctx.db.query(`UPDATE agents SET enabled = true WHERE name = 'local'`);
  });
});

describe('artifact upload', () => {
  let ctx: Ctx;
  let uid = '';
  let jobId = 0;
  before(async () => {
    ctx = await makeApp();
    assert.equal((await addCheck(ctx, { name: 'Art', slug: 'art' })).statusCode, 302);
    const { job, post } = await dispatch(ctx, 'art', {
      status: 'failed',
      error: 'boom',
      has_artifacts: true,
    });
    assert.equal(post.statusCode, 200);
    jobId = job.job_id;
    uid = `job-${jobId}`;
  });
  after(async () => {
    await ctx.close();
  });

  it('accepts only a plain whole number as a job id on the evidence routes', async () => {
    for (const bad of ['1e3', '0x10', '1.5', '-1', '0', '9'.repeat(30)]) {
      for (const tail of ['', '/plan', '/done']) {
        const r = await ctx.app.inject({
          method: 'POST',
          url: `/api/v1/agent/results/${encodeURIComponent(bad)}/artifacts${tail}`,
          headers: { ...auth, 'content-type': 'application/json' },
          payload: '{}',
        });
        assert.equal(r.statusCode, 400, `${bad}${tail}: ${r.body}`);
      }
    }
  });

  it('extracts the report and links it to the run', async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-src-'));
    fs.mkdirSync(path.join(src, 'html'));
    fs.mkdirSync(path.join(src, 'test-results', 't1'), { recursive: true });
    fs.writeFileSync(path.join(src, 'html', 'index.html'), '<h1>report</h1>');
    fs.writeFileSync(path.join(src, 'test-results', 't1', 'trace.zip'), 'zip');
    fs.writeFileSync(path.join(src, 'test-results', 't1', 'video.webm'), 'webm');
    fs.writeFileSync(path.join(src, 'test-results', 't1', 'shot.png'), 'png');
    const body = await tarBuffer(src, ['html', 'test-results']);
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...auth, 'content-type': 'application/gzip' },
      payload: body,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(
      (await ctx.db.query('SELECT report_path FROM runs WHERE uid = $1', [uid])).rows[0]
        .report_path,
      `${uid}/html/index.html`,
    );

    const report = await ctx.app.inject({
      method: 'GET',
      url: `/artifacts/${uid}/html/index.html`,
      headers: ADMIN,
    });
    assert.equal(report.statusCode, 200);
    assert.match(report.body, /report/);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/artifacts/${uid}/html/index.html` }))
        .statusCode,
      401,
      'artifacts need auth',
    );

    const detail = await ctx.app.inject({ method: 'GET', url: `/runs/${uid}`, headers: ADMIN });
    assert.match(detail.body, /Open full Playwright report/);
    assertHas(detail.body, 'video');
    assert.match(detail.body, /shot\.png/);
    assert.match(detail.body, /trace\.zip/);
  });

  it('refuses path traversal and symlinks inside the archive', async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-evil-'));
    const sub = path.join(src, 'inner');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(src, 'escape.txt'), 'pwned');
    fs.writeFileSync(path.join(sub, 'fine.txt'), 'ok');
    fs.symlinkSync('/etc/passwd', path.join(sub, 'link'));
    const body = await tarBuffer(sub, ['../escape.txt', 'fine.txt', 'link'], {
      preservePaths: true,
    });
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...auth, 'content-type': 'application/gzip' },
      payload: body,
    });
    assert.equal(r.statusCode, 200, r.body);
    const dest = path.join(ctx.cfg.artifactDir, uid);
    assert.ok(fs.existsSync(path.join(dest, 'fine.txt')), 'regular file kept');
    assert.ok(!fs.existsSync(path.join(dest, 'link')), 'symlink dropped');
    assert.ok(
      !fs.existsSync(path.join(ctx.cfg.artifactDir, 'escape.txt')),
      'no write outside the folder',
    );
    assert.ok(
      !fs.existsSync(path.join(path.dirname(ctx.cfg.artifactDir), 'escape.txt')),
      'no write outside the folder (parent)',
    );
  });

  it('rejects oversized uploads and cleans up', async () => {
    const big = Buffer.alloc(6 * 1024 * 1024, 7); // limit is 5 MB in the test config
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...auth, 'content-type': 'application/gzip' },
      payload: big,
    });
    assert.ok(r.statusCode === 413 || r.statusCode >= 400, `got ${r.statusCode}`);
    assert.equal(
      fs.readdirSync(ctx.cfg.artifactDir).filter((n) => n.startsWith('.incoming-')).length,
      0,
      'temp folders removed',
    );
  });

  it('refuses a valid archive larger than the limit with 413, and leaves nothing behind', async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-big-'));
    fs.writeFileSync(path.join(src, 'big.bin'), crypto.randomBytes(6 * 1024 * 1024)); // does not compress
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...auth, 'content-type': 'application/gzip' },
      payload: await tarBuffer(src, ['big.bin']),
    });
    assert.equal(r.statusCode, 413, r.body);
    assert.equal(
      fs.readdirSync(ctx.cfg.artifactDir).filter((n) => n.startsWith('.incoming-')).length,
      0,
      'temp folders removed',
    );
  });

  it('answers 400, not a server error, for an upload that is not an archive', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...auth, 'content-type': 'application/gzip' },
      payload: Buffer.alloc(4096, 7),
    });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.body, /not a valid archive/);
  });

  it('404s for results that do not exist or belong to someone else', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/424242/artifacts`,
      headers: { ...auth, 'content-type': 'application/gzip' },
      payload: Buffer.from('x'),
    });
    assert.equal(r.statusCode, 404);
  });
});

describe('retention', () => {
  it('removes old runs and old artifact folders', async () => {
    const ctx = await makeApp({ runRetentionDays: 30, artifactRetentionDays: 7 });
    try {
      assert.equal((await addCheck(ctx, { name: 'R', slug: 'r' })).statusCode, 302);
      await dispatch(ctx, 'r', { steps: { total: 5 } });
      await ctx.db.query(`UPDATE runs SET ts = now() - interval '40 days'`);
      const old = path.join(ctx.cfg.artifactDir, 'job-1');
      fs.mkdirSync(old);
      fs.utimesSync(
        old,
        new Date(Date.now() - 10 * 86400_000),
        new Date(Date.now() - 10 * 86400_000),
      );
      const fresh = path.join(ctx.cfg.artifactDir, 'job-2');
      fs.mkdirSync(fresh);
      const out = await retentionTick(ctx.db, ctx.cfg);
      assert.equal(out.runs, 1);
      assert.equal(out.artifacts, 1);
      assert.ok(!fs.existsSync(old));
      assert.ok(fs.existsSync(fresh));
      assert.equal(
        (await ctx.db.query('SELECT count(*)::int AS n FROM run_steps')).rows[0].n,
        0,
        'steps cascade',
      );
    } finally {
      await ctx.close();
    }
  });
});
