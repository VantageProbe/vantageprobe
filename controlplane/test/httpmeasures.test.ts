import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { checkSeries, parseMetrics } from '../src/chartdata';

describe('the measures an HTTP check can chart besides its phases', () => {
  let ctx: TestCtx;
  let checkId = '';
  let orgId = '';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Web',
      slug: 'web',
      type: 'http',
      target: 'https://a.test',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    for (const [i, redirects, bytes] of [
      [0, 0, 1200],
      [1, 2, 4800],
      [2, 1, 900],
    ] as const)
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, extra)
         VALUES ($1, $1, now() - make_interval(mins => $2), $3, 't', 'passed', 200, $4, 'a1', $5)`,
        [
          `job-m${i}`,
          3 - i,
          checkId,
          orgId,
          JSON.stringify({
            data: {
              ttfb_ms: 100 + i * 10,
              bytes,
              redirects: redirects ? { count: redirects } : undefined,
            },
          }),
        ],
      );
  });
  after(async () => {
    await ctx.close();
  });
  const window = () => [new Date(Date.now() - 3600_000), new Date(Date.now() + 60_000)] as const;
  const values = async (m: 'ttfb' | 'size' | 'redirects') => {
    const [from, to] = window();
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, m);
    return { label: s.label, unit: s.unit, v: s.series[0].points.map((p) => p[1]) };
  };

  it('asks for them by name', () => {
    assert.deepEqual(parseMetrics(['ttfb', 'size', 'redirects', 'nonsense']), [
      'ttfb',
      'size',
      'redirects',
    ]);
  });
  it('draws the time to the first byte the agent measured', async () => {
    const r = await values('ttfb');
    assert.equal(r.label, 'Time to first byte');
    assert.deepEqual(r.v, [100, 110, 120]);
  });
  it('draws the size of the answer, and the number of redirects (none when there were none)', async () => {
    assert.deepEqual((await values('size')).v, [1200, 4800, 900]);
    assert.deepEqual((await values('redirects')).v, [0, 2, 1]);
  });

  it('draws the status code of each run', async () => {
    const [from, to] = window();
    await ctx.db.query(
      `UPDATE runs SET extra = jsonb_set(extra, '{data,status_code}', to_jsonb(CASE uid WHEN 'job-m1' THEN 503 ELSE 200 END)) WHERE check_id = $1`,
      [checkId],
    );
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'status');
    assert.equal(s.label, 'HTTP status code');
    assert.deepEqual(
      s.series[0].points.map((p) => p[1]),
      [200, 503, 200],
    );
  });
  it('draws how many answers were in each class of status, as a share of the runs in a stretch', async () => {
    const [from, to] = window();
    // job-m0 200, job-m1 503, job-m2 200 (set above); one more run, a 404, in the same stretch as m2 at 1 minute ago
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, extra)
       VALUES ('job-m3', 'job-m3', now() - interval '1 minute', $1, 't', 'failed', 90, $2, 'a1', '{"data":{"status_code":404}}')`,
      [checkId, orgId],
    );
    const share = async (c: string) =>
      (
        await checkSeries(ctx.db, orgId, checkId, from, to, `statusclass:${c}xx` as any)
      ).series[0].points.map((p) => p[1]);
    assert.deepEqual(await share('2'), [100, 0, 100, 0]);
    assert.deepEqual(await share('5'), [0, 100, 0, 0]);
    assert.deepEqual(await share('4'), [0, 0, 0, 100]);
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'statusclass:5xx' as any);
    assert.equal(s.label, 'Answers in 5xx (% of runs)');
    assert.equal(s.unit, 'pct');
    assert.deepEqual(parseMetrics(['statusclass:4xx', 'statusclass:9xx']), ['statusclass:4xx']);
    await ctx.db.query(`DELETE FROM runs WHERE uid = 'job-m3'`);
  });
  it('draws what a ping answered: packets and the fastest, average and slowest answer', async () => {
    const [from, to] = window();
    await ctx.db.query(
      `UPDATE runs SET extra = jsonb_set(extra, '{data}', extra->'data' || '{"sent":5,"received":4,"min_ms":9,"avg_ms":12,"max_ms":20}'::jsonb) WHERE uid = 'job-m0'`,
    );
    const got = async (m: 'ping:sent' | 'ping:received' | 'ping:avg' | 'ping:max') =>
      (await checkSeries(ctx.db, orgId, checkId, from, to, m)).series[0].points.map((p) => p[1]);
    assert.deepEqual(await got('ping:sent'), [5]);
    assert.deepEqual(await got('ping:received'), [4]);
    assert.deepEqual(await got('ping:avg'), [12]);
    assert.deepEqual(await got('ping:max'), [20]);
    assert.deepEqual(parseMetrics(['ping:min', 'ping:nonsense']), ['ping:min']);
  });
  it('draws whether a step succeeded: 100 when it ran and passed, 0 in the run that broke on it', async () => {
    const [from, to] = window();
    const spans = JSON.stringify([
      { step: 'login', startMs: 0, ms: 100 },
      { step: 'pay', startMs: 120, ms: 200 },
    ]);
    await ctx.db.query(
      `UPDATE runs SET extra = jsonb_set(extra, '{data,step_spans}', $2::jsonb) WHERE check_id = $1`,
      [checkId, spans],
    );
    await ctx.db.query(`UPDATE runs SET status = 'failed' WHERE uid = 'job-m1'`);
    await ctx.db.query(
      `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) SELECT uid, s, 100, org_id, ts FROM runs, unnest(ARRAY['login','pay']) s WHERE check_id = $1`,
      [checkId],
    );
    const pay = (
      await checkSeries(ctx.db, orgId, checkId, from, to, 'stepok:pay')
    ).series[0].points.map((p) => p[1]);
    const login = (
      await checkSeries(ctx.db, orgId, checkId, from, to, 'stepok:login')
    ).series[0].points.map((p) => p[1]);
    assert.deepEqual(pay, [100, 0, 100]);
    assert.deepEqual(login, [100, 100, 100]);
  });
});
