import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { checkSeries } from '../src/chartdata';

// A chart that averages must not hide what the average hides: a spike has to stay visible, and a check that runs every 10 or 15 seconds has to be drawn at that
// resolution, not rounded to minutes.
describe('how finely a chart draws a check that runs every few seconds', () => {
  let ctx: TestCtx;
  let orgId: string;
  let checkId: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Fast',
      slug: 'fast',
      type: 'http',
      target: 'https://fast.example.com',
      interval_seconds: '10',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    // a day of runs every 10 seconds (8,640), all about 100 ms, and one run of 5 seconds in the middle of it
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (200000 + g), 'job-' || (200000 + g), now() - make_interval(secs => g * 10), $1, 't', 'passed',
              CASE WHEN g = 4000 THEN 5000 ELSE 100 + (g % 5) END, $2, 'a1'
         FROM generate_series(1, 8640) g`,
      [checkId, orgId],
    );
  });
  after(async () => {
    await ctx.close();
  });
  const last = (hours: number) =>
    [new Date(Date.now() - hours * 3600_000), new Date(Date.now() + 60_000)] as const;

  it('draws every run as a point, at the real spacing, for a window of a few thousand runs', async () => {
    const [from, to] = last(6); // 2,160 runs
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'total');
    assert.equal(s.exact, true, 'each point is one run: an instant, not a range');
    assert.ok(
      s.series[0].points.length >= 2100,
      `one point per run (${s.series[0].points.length})`,
    );
    assert.ok(
      s.bin >= 9 && s.bin <= 11,
      `a point stands for the 10 seconds between runs, not a minute (${s.bin})`,
    );
  });

  it('groups a long window by what the screen can show, not by minutes, and keeps the range of each group', async () => {
    const [from, to] = last(24);
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'total');
    assert.notEqual(s.exact, true, 'a window with thousands of runs is grouped');
    const pts = s.series[0].points;
    assert.ok(pts.length > 300 && pts.length <= 700, `about 600 points, not 288 (${pts.length})`);
    assert.ok(s.bin < 200 && s.bin >= 100, `a bucket of two minutes or so (${s.bin} s)`);
    for (const p of pts) {
      const m = p[2] as { runs: number; min?: number; max?: number };
      if (p[1] === null || m.min === undefined) continue;
      assert.ok(
        m.min <= (p[1] as number) && (p[1] as number) <= (m.max as number),
        'the average lies in its own range',
      );
    }
  });

  it('keeps a spike visible: the point that averages it still says how slow its slowest run was', async () => {
    const [from, to] = last(24);
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'total');
    const spike = s.series[0].points.find((p) => (p[2] as { max?: number }).max === 5000);
    assert.ok(spike, 'the 5 second run is in the range of one of the points');
    assert.ok(
      (spike[1] as number) < 600,
      `while the average barely moves (${spike[1]} ms): this is what hiding it looked like`,
    );
    assert.equal(
      (spike[2] as { uid?: string }).uid,
      'job-' + (200000 + 4000),
      'a click opens that very run',
    );
  });

  it('can draw groups finer than a minute for a window of a few minutes with many runs', async () => {
    // 4,000 runs a second apart over about an hour from many agents: the group is a few seconds, which a floor of a minute would have forbidden
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (900000 + g), 'job-' || (900000 + g), now() - make_interval(secs => 100000 + g), $1, 't', 'passed', 100, $2, 'a2'
         FROM generate_series(1, 4000) g`,
      [checkId, orgId],
    );
    const from = new Date(Date.now() - 100000 * 1000 - 4100 * 1000);
    const to = new Date(Date.now() - 100000 * 1000 + 60_000);
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'total');
    assert.ok(s.bin < 60 && s.bin >= 1, `a group of ${s.bin} seconds`);
  });
});
