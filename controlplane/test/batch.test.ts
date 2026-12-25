import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { AGENT_AUTH, ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { MAX_BATCH } from '../src/agentApi';
import { scheduleTick } from '../src/scheduler';

const gz = (v: unknown) =>
  zlib.gzipSync(Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)));
const jsonGz = { ...AGENT_AUTH, 'content-type': 'application/json', 'content-encoding': 'gzip' };

// Agents send compressed bodies and batches of results; each result in a batch is judged on its own.
describe('compressed and batched results', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  const addChecks = async (n: number, prefix: string) => {
    for (let i = 0; i < n; i++)
      await ctx.app.inject({
        method: 'POST',
        url: '/checks',
        headers: { ...ADMIN, ...form },
        payload: enc({
          name: `${prefix}${i}`,
          type: 'http',
          target: 'https://example.com',
          interval_seconds: '30',
          timeout_seconds: '20',
          enabled: 'on',
          all_agents: 'on',
        }),
      });
  };
  const leaseAll = async () => {
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
    );
    await scheduleTick(ctx.db);
    const jobs: { job_id: number; check: { slug: string } }[] = [];
    for (let i = 0; i < 50; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      jobs.push(r.json());
    }
    return jobs;
  };
  const result = (job_id: number, o: Record<string, unknown> = {}) => ({
    job_id,
    status: 'passed',
    started_at: new Date().toISOString(),
    duration_ms: 90,
    ...o,
  });
  const batch = (results: unknown[], headers: Record<string, string> = AGENT_AUTH) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results/batch',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: { results },
    });

  it('accepts a single result sent gzip-compressed', async () => {
    await addChecks(1, 'gz');
    const [job] = await leaseAll();
    assert.ok(job);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: jsonGz,
      payload: gz(
        result(job.job_id, {
          requests: Array.from({ length: 400 }, (_, i) => ({
            url: `https://x.test/${i}`,
            method: 'GET',
            status: 200,
            startMs: i,
            totalMs: 5,
          })),
        }),
      ),
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM run_requests WHERE run_uid = $1`, [
          `job-${job.job_id}`,
        ])
      ).rows[0].n,
      400,
      'the compressed body was read in full',
    );
  });

  it('stores a whole batch in one request and answers for each result', async () => {
    await addChecks(12, 'b');
    const jobs = await leaseAll();
    assert.ok(jobs.length >= 12);
    const r = await batch(
      jobs.map((j, i) =>
        result(j.job_id, i % 5 === 0 ? { status: 'failed', error: 'refused' } : {}),
      ),
    );
    assert.equal(r.statusCode, 200, r.body);
    const out = r.json().results as { job_id: number; status: string }[];
    assert.equal(out.length, jobs.length);
    assert.ok(out.every((o, i) => o.status === 'ok' && o.job_id === jobs[i].job_id));
    const stored = (
      await ctx.db.query(`SELECT count(*)::int AS n FROM runs WHERE uid = ANY($1)`, [
        jobs.map((j) => `job-${j.job_id}`),
      ])
    ).rows[0].n;
    assert.equal(stored, jobs.length, 'every result is stored');
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM runs WHERE uid = ANY($1) AND status = 'failed'`,
          [jobs.map((j) => `job-${j.job_id}`)],
        )
      ).rows[0].n,
      Math.ceil(jobs.length / 5),
    );
  });

  it('a compressed batch works too', async () => {
    await addChecks(3, 'bg');
    const jobs = await leaseAll();
    assert.ok(jobs.length >= 3);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results/batch',
      headers: jsonGz,
      payload: gz({ results: jobs.map((j) => result(j.job_id)) }),
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.ok((r.json().results as { status: string }[]).every((o) => o.status === 'ok'));
  });

  it('judges each result on its own: a job that is not open, a malformed result and a good one in the same batch', async () => {
    await addChecks(1, 'mix');
    const [job] = await leaseAll();
    assert.ok(job);
    const r = await batch([
      result(job.job_id),
      result(job.job_id),
      result(99999999),
      { job_id: 'x', status: 'passed', started_at: new Date().toISOString() },
      result(job.job_id, { status: 'maybe' }),
    ]);
    const out = r.json().results as { status: string; error?: string }[];
    assert.deepEqual(
      out.map((o) => o.status),
      ['ok', 'ok', 'invalid', 'invalid', 'invalid'], // the first two are the same one, which is stored once
    );
    assert.match(out[2].error ?? '', /unknown job/);
    assert.match(out[3].error ?? '', /job_id/);
    assert.match(out[4].error ?? '', /status/);
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM runs WHERE uid = $1`, [
          `job-${job.job_id}`,
        ])
      ).rows[0].n,
      1,
      'one run, not two',
    );
  });

  it('answers a result that comes again as it did the first time, also when the two come at the same moment', async () => {
    await addChecks(2, 'again');
    const [job, cancelled] = await leaseAll();
    assert.ok(job && cancelled);
    const first = await Promise.all(
      Array.from({ length: 8 }, (_, i) => batch([result(job.job_id, { duration_ms: 100 + i })])),
    );
    const again = await batch([result(job.job_id, { status: 'failed', duration_ms: 5 })]);
    for (const r of [...first, again])
      assert.deepEqual(r.json().results, [{ job_id: job.job_id, status: 'ok' }], r.body);
    const { rows } = await ctx.db.query(
      `SELECT status, count(*) OVER ()::int AS n FROM runs WHERE uid = $1`,
      [`job-${job.job_id}`],
    );
    assert.deepEqual(rows, [{ status: 'passed', n: 1 }], 'one run, and it is the first one');

    // what a person has cancelled is not taken, however often it comes
    await ctx.db.query(`UPDATE jobs SET status = 'expired', cancelled_at = now() WHERE id = $1`, [
      cancelled.job_id,
    ]);
    for (let i = 0; i < 2; i++) {
      const [out] = (await batch([result(cancelled.job_id)])).json().results;
      assert.equal(out.status, 'invalid');
      assert.match(out.error, /cancelled/);
    }
  });

  it('refuses what is not a batch, too big a batch, a disabled agent and a bad token', async () => {
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/agent/results/batch',
          headers: { ...AGENT_AUTH, 'content-type': 'application/json' },
          payload: { results: 'nope' },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/agent/results/batch',
          headers: { ...AGENT_AUTH, 'content-type': 'application/json' },
          payload: {},
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (await batch(Array.from({ length: MAX_BATCH + 1 }, (_, i) => result(i)))).statusCode,
      413,
    );
    assert.equal((await batch([], { authorization: 'Bearer nope' })).statusCode, 401);
    const empty = await batch([]); // with which an agent finds out whether results can be sent
    assert.deepEqual([empty.statusCode, empty.json()], [200, { results: [] }]);
    await ctx.db.query(`UPDATE agents SET enabled = false`);
    assert.equal((await batch([result(1)])).statusCode, 403);
    await ctx.db.query(`UPDATE agents SET enabled = true`);
  });

  it('rejects a body that is not valid gzip, and one that inflates past the limit', async () => {
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: jsonGz,
      payload: Buffer.from('this is not gzip'),
    });
    assert.equal(bad.statusCode, 400, bad.body);
    // 70 MB of zeros compresses to about 70 KB: a body that is small on the wire and huge once read
    const bomb = zlib.gzipSync(
      Buffer.concat([
        Buffer.from('{"results":["'),
        Buffer.alloc(70 * 1024 * 1024, 0x61),
        Buffer.from('"]}'),
      ]),
    );
    assert.ok(bomb.length < 200_000);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results/batch',
      headers: jsonGz,
      payload: bomb,
    });
    assert.ok(
      r.statusCode === 413 || r.statusCode === 400,
      `refused, not read (HTTP ${r.statusCode})`,
    );
  });

  it('leaves evidence uploads alone (stored compressed, not inflated), and refuses one that is not an archive without crashing', async () => {
    const jobId = (await ctx.db.query(`SELECT job_id FROM runs WHERE job_id IS NOT NULL LIMIT 1`))
      .rows[0].job_id;
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...AGENT_AUTH, 'content-type': 'application/gzip' },
      payload: gz('valid gzip, but not a tarball'),
    });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().error, /not a valid archive/);
    await new Promise((res) => setTimeout(res, 150)); // a late error from the parser would end this process
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/healthz' })).statusCode,
      200,
      'and the server is still serving',
    );
  });
});
