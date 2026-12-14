import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import {
  checkOverview,
  checkSeries,
  checkSeriesMulti,
  MAX_METRICS,
  parseMetrics,
} from '../src/chartdata';
import { assertHas } from './dom';

describe('time range of a check', () => {
  let ctx: TestCtx;
  let org: string;
  let checkId: string;
  let agent: string;
  let n = 9000;
  const run = (minsAgo: number, status: string, ms: number, manual = false) =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms, maintenance, manual) VALUES ($1,$1,now() - make_interval(mins => $2),$3,$4,$5,'local','hq','c',$6,$7,$8,$8)`,
      [`job-${n++}`, minsAgo, checkId, org, agent, status, ms, manual],
    );
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    for (let i = 0; i < 40; i++) await run(i * 30, i % 10 === 3 ? 'failed' : 'passed', 100 + i); // 20 hours, a run every 30 minutes
    await run(5 * 24 * 60, 'passed', 900); // five days ago
    await run(2, 'failed', 5, true); // a person's test is never drawn
  });
  after(async () => {
    await ctx.close();
  });

  it('draws every run in a short window and buckets a long one, leaving on-demand tests out', async () => {
    const short = await checkSeries(
      ctx.db,
      org,
      checkId,
      new Date(Date.now() - 24 * 3600_000),
      new Date(),
    );
    // 36 passed runs, and the 4 failed ones as gaps in the line (no value), so the line never runs across a failure as if it had passed
    assert.equal(short.series[0].points.length, 40);
    assert.equal(short.series[0].points.filter((p) => p[1] === null).length, 4);
    assert.equal(short.series[0].points.filter((p) => p[1] !== null).length, 36);
    assert.equal(short.marks.length, 4);
    assert.ok(short.marks.every((m) => m.n === 1 && m.uid));
    assert.equal(
      short.series[0].points.some((p) => p[1] === 5),
      false,
      'the on-demand run is not in the chart',
    );
    for (
      let i = 0;
      i < 3300;
      i++ // more runs than are drawn one by one (3,000)
    )
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms) VALUES ($1,$1,now() - make_interval(mins => $2),$3,$4,$5,'local','hq','c','passed',200)`,
        [`job-${n++}`, 600 + (i % 1400), checkId, org, agent],
      );
    const long = await checkSeries(
      ctx.db,
      org,
      checkId,
      new Date(Date.now() - 6 * 86400_000),
      new Date(),
    );
    assert.ok(
      long.bin >= 60 && long.series[0].points.length < 700,
      `buckets, not ${long.series[0].points.length} raw points`,
    );
    assert.ok(long.series[0].points.every((p) => (p[2] as { runs: number }).runs >= 1));
    assert.ok(long.marks.every((m) => m.w === long.bin * 1000 && m.of !== undefined));
  });

  it('charts one step, or how many requests a run made, instead of the whole transaction', async () => {
    for (const r of (
      await ctx.db.query(
        `SELECT uid FROM runs WHERE agent_id = 'local' AND status = 'passed' AND NOT manual ORDER BY ts DESC LIMIT 6`,
      )
    ).rows) {
      await ctx.db.query(
        `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1, 'Search', 250, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1)), ($1, 'Checkout', 900, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [r.uid],
      );
      await ctx.db.query(`UPDATE runs SET request_count = 40, failed_requests = 2 WHERE uid = $1`, [
        r.uid,
      ]);
    }
    const step = await checkSeries(
      ctx.db,
      org,
      checkId,
      new Date(Date.now() - 24 * 3600_000),
      new Date(),
      'step:Checkout',
    );
    assert.equal(step.unit, 'ms');
    assert.equal(step.label, 'Step: Checkout');
    const stepVals = step.series[0].points.filter((p) => p[1] !== null);
    assert.equal(stepVals.length, 6);
    assert.ok(stepVals.every((p) => p[1] === 900 && p[2]?.uid));
    assert.equal(step.series[0].points.length - stepVals.length, 4, 'the failed runs are gaps');
    const reqs = await checkSeries(
      ctx.db,
      org,
      checkId,
      new Date(Date.now() - 24 * 3600_000),
      new Date(),
      'requests',
    );
    assert.equal(reqs.unit, 'count');
    assert.equal(reqs.label, 'Requests per run');
    assert.ok(reqs.series[0].points.filter((p) => p[1] !== null).every((p) => p[1] === 40));
    const failed = await checkSeries(
      ctx.db,
      org,
      checkId,
      new Date(Date.now() - 6 * 86400_000),
      new Date(),
      'failed_requests',
    );
    assert.equal(failed.unit, 'count');
    const longStep = await checkSeries(
      ctx.db,
      org,
      checkId,
      new Date(Date.now() - 30 * 86400_000),
      new Date(),
      'step:Search',
    );
    assert.equal(longStep.label, 'Step: Search');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${checkId}/series?from=${new Date(Date.now() - 3 * 3600_000).toISOString()}&to=${new Date().toISOString()}&metric=step:Search`,
          headers: ADMIN,
        })
      ).json().label,
      'Search',
    );
  });

  it('the overview covers the history, and the page and endpoint serve the chart', async () => {
    const ov = await checkOverview(ctx.db, org, checkId);
    assert.ok(ov && ov.points.length > 10 && ov.fails.length > 0);
    assert.equal(
      ov.to - ov.from,
      7 * 86400_000,
      'five days of history: the strip covers the next preset up, so 24h and 7d are real windows and 30d has nothing behind it',
    );
    // where a failure happened the strip has no value, so its line stops at the red band instead of running on under it
    const failedAt = new Set(ov.fails.map((f) => f[0]));
    const under = ov.points.filter((p) => failedAt.has(p[0]));
    assert.ok(under.length > 0 && under.every((p) => p[1] === null), 'no line under a failure');
    assert.ok(
      ov.points.some((p) => p[1] !== null),
      'and the rest of the history still has one',
    );
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assertHas(page, '.rangenav');
    assertHas(page, '[id="txchart"]');
    assert.match(page, /rangenav\.js/);
    const from = new Date(Date.now() - 3 * 3600_000).toISOString(),
      to = new Date().toISOString();
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/series?from=${from}&to=${to}`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.ok(Array.isArray(r.json().series));
    for (const bad of ['', `?from=${to}&to=${from}`, '?from=x&to=y', `?from=2000-01-01&to=${to}`])
      assert.equal(
        (
          await ctx.app.inject({
            method: 'GET',
            url: `/checks/${checkId}/series${bad}`,
            headers: ADMIN,
          })
        ).statusCode,
        400,
      );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/00000000-0000-0000-0000-000000000000/series?from=${from}&to=${to}`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
  });

  describe('several measures on one chart', () => {
    const window = () => [new Date(Date.now() - 24 * 3600_000), new Date()] as const;

    it('reads the measures a request asks for: the valid ones, each once, a few at most', () => {
      assert.deepEqual(parseMetrics(undefined), ['total']);
      assert.deepEqual(parseMetrics('step:Search'), ['step:Search']);
      assert.deepEqual(parseMetrics(['total', 'step:Search', 'total']), ['total', 'step:Search']);
      assert.deepEqual(
        parseMetrics(['bogus', 'vital:bogus', 'step:']),
        ['total'],
        'nothing valid is the whole transaction',
      );
      assert.deepEqual(parseMetrics(['requests', 'bogus', 'failed_requests']), [
        'requests',
        'failed_requests',
      ]);
      assert.equal(
        parseMetrics(Array.from({ length: 30 }, (_, i) => `step:S${i}`)).length,
        MAX_METRICS,
      );
      assert.ok(MAX_METRICS >= 10, 'enough to compare every step of a long transaction');
    });

    it('draws each measure as its own line, named for what it is, in different colours', async () => {
      const [from, to] = window();
      const part = await checkSeriesMulti(ctx.db, org, checkId, from, to, [
        'total',
        'step:Checkout',
        'step:Search',
      ]);
      assert.equal(part.unit, 'ms');
      assert.deepEqual(
        part.series.map((x) => x.label),
        ['Transaction time', 'Step: Checkout', 'Step: Search'],
      );
      assert.equal(new Set(part.series.map((x) => x.color)).size, 3);
      assert.equal(
        new Set(part.series.map((x) => x.id)).size,
        3,
        'ids are distinct, so toggling one does not toggle another',
      );
      assert.ok(part.series.every((x) => x.points.length > 0));
      // a failed run has no value (a gap in the line); every other run has this step's time
      const vals = (i: number) => part.series[i].points.map((p) => p[1]).filter((v) => v !== null);
      assert.ok(vals(1).length > 0 && vals(1).every((v) => v === 900));
      assert.ok(vals(2).length > 0 && vals(2).every((v) => v === 250));
    });

    it('leaves out a measure in another unit, since one chart has one scale', async () => {
      const [from, to] = window();
      const mixed = await checkSeriesMulti(ctx.db, org, checkId, from, to, [
        'total',
        'requests',
        'step:Search',
      ]);
      assert.deepEqual(
        mixed.series.map((x) => x.label),
        ['Transaction time', 'Step: Search'],
        'times with times, the count is left out',
      );
      const counts = await checkSeriesMulti(ctx.db, org, checkId, from, to, [
        'requests',
        'failed_requests',
      ]);
      assert.equal(counts.unit, 'count');
      assert.deepEqual(
        counts.series.map((x) => x.label),
        ['Requests per run', 'Failed requests per run'],
      );
    });

    it('is the same as one measure when only one is asked for', async () => {
      const [from, to] = window();
      assert.deepEqual(
        await checkSeriesMulti(ctx.db, org, checkId, from, to, ['step:Checkout']),
        await checkSeries(ctx.db, org, checkId, from, to, 'step:Checkout'),
      );
    });

    it('is served by the series route when the measure is repeated in the address', async () => {
      const [from, to] = window();
      const r = await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/series?from=${from.toISOString()}&to=${to.toISOString()}&metric=total&metric=step:Checkout`,
        headers: ADMIN,
      });
      assert.equal(r.statusCode, 200);
      assert.deepEqual(
        r.json().series.map((x: { label: string }) => x.label),
        ['Transaction time', 'Checkout'],
      );
    });
  });
});
