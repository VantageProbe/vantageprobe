import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { checkOverview, checkSeries } from '../src/chartdata';

// A check that runs often has more runs in a day than the chart draws one by one, so its points are averages of many runs. A click on one has to open a run,
// and the strip under the range buttons has to show the measure the chart does.
describe('a long window of a busy check', () => {
  let ctx: TestCtx;
  let orgId: string;
  let checkId: string;
  const N = 3200; // more runs in the window than are drawn one by one (3,000): the chart groups them
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Busy',
      slug: 'busy',
      type: 'http',
      target: 'https://busy.example.com',
      interval_seconds: '10',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, dest_loss_pct, org_id, agent_id)
       SELECT 'job-' || (100000 + g), 'job-' || (100000 + g), now() - make_interval(secs => g * 5), $1, 't',
              CASE WHEN g % 400 = 7 THEN 'failed' ELSE 'passed' END,
              100 + (g % 50),                      -- the slowest of any stretch is a known run
              CASE WHEN g % 100 = 3 THEN 60 ELSE 0 END, $2, 'a1'
         FROM generate_series(1, ${N}) g`,
      [checkId, orgId],
    );
    // the latest run has a path, so the page has a Network tab
    await ctx.db.query(
      `INSERT INTO hops (run_uid, hop, ip, loss_pct, sent, avg_ms, org_id, ts) VALUES ('job-100001', 1, '10.0.0.1', 0, 10, 2, (SELECT org_id FROM runs WHERE uid = 'job-100001'), (SELECT ts FROM runs WHERE uid = 'job-100001')), ('job-100001', 2, '203.0.113.9', 0, 10, 9, (SELECT org_id FROM runs WHERE uid = 'job-100001'), (SELECT ts FROM runs WHERE uid = 'job-100001'))`,
    );
  });
  after(async () => {
    await ctx.close();
  });
  const window = () =>
    [new Date(Date.now() - 6 * 3600_000), new Date(Date.now() + 60_000)] as const;

  it('gives every averaged point a run to open, and it is the slowest of the runs it averages', async () => {
    const [from, to] = window();
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'total');
    const pts = s.series[0].points;
    assert.ok(
      pts.length > 20 && pts.length < N,
      `the points are buckets, not one per run (${pts.length})`,
    );
    const withRun = pts.filter((p) => p[2] && (p[2] as { uid?: string }).uid);
    assert.equal(
      withRun.length,
      pts.length,
      'every point names a run: a click on it opens that run, not a list of a time window',
    );
    // the run named is a real run of that bucket, and one that passed with the highest time
    const p = pts.find((x) => x[1] !== null)!;
    const uid = (p[2] as { uid: string }).uid;
    const run = (
      await ctx.db.query('SELECT status, duration_ms, ts FROM runs WHERE uid = $1', [uid])
    ).rows[0];
    assert.equal(run.status, 'passed');
    assert.ok(run.duration_ms >= Number(p[1]), 'at least as slow as the average of its bucket');
  });

  it('names the run with the most loss for a loss point', async () => {
    const [from, to] = window();
    const s = await checkSeries(ctx.db, orgId, checkId, from, to, 'net:loss');
    const bucketsWithLoss = s.series[0].points.filter((p) => Number(p[1]) > 0);
    assert.ok(bucketsWithLoss.length > 0);
    for (const p of bucketsWithLoss) {
      const uid = (p[2] as { uid: string }).uid;
      const run = (await ctx.db.query('SELECT dest_loss_pct FROM runs WHERE uid = $1', [uid]))
        .rows[0];
      assert.equal(
        Number(run.dest_loss_pct),
        60,
        'the run opened for a point with loss is a run that lost packets',
      );
    }
  });

  it('draws the strip for the measure it is asked for, not always the response time', async () => {
    const time = (await checkOverview(ctx.db, orgId, checkId, 'total'))!;
    const loss = (await checkOverview(ctx.db, orgId, checkId, 'net:loss'))!;
    const tv = time.points.map((p) => p[1]).filter((v): v is number => v !== null);
    const lv = loss.points.map((p) => p[1]).filter((v): v is number => v !== null);
    assert.ok(Math.max(...tv) >= 100, 'the response-time strip is in milliseconds');
    assert.ok(Math.max(...lv) <= 60 && lv.some((v) => v > 0), 'the loss strip is in percent');
    assert.ok(
      lv.length >= tv.length,
      'a stretch with a failed run still has a loss to draw; it has no response time',
    );
  });

  it('serves that strip over the API for the measure picker', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/overview?metric=net:loss`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200, r.body.slice(0, 200));
    const body = r.json();
    assert.ok(Array.isArray(body.points) && body.points.length > 0);
    assert.ok(body.points.some((p: [number, number | null]) => p[1] === 60 || (p[1] ?? 0) > 0));
    const other = await ctx.app.inject({
      method: 'GET',
      url: `/checks/00000000-0000-0000-0000-000000000000/overview`,
      headers: ADMIN,
    });
    assert.equal(other.statusCode, 404);
  });

  it('has one strip, for the measure the chart opens on; the strip of loss is one choice away', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assert.equal(
      (page.match(/class="rangenav"[^>]*data-chart="txchart"/g) ?? []).length,
      1,
      'one strip for the performance chart',
    );
    const m =
      /data-chart="txchart"[^>]*data-overview="([^"]*)"/.exec(page) ??
      /data-overview="([^"]*)"[^>]*data-chart="txchart"/.exec(page);
    assert.ok(m, 'the strip is for the one chart');
    const ov = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    const vals = ov.points
      .map((p: [number, number | null]) => p[1])
      .filter((v: number | null) => v !== null);
    assert.ok(
      Math.max(...vals) >= 100,
      'the response time in milliseconds, which is what an HTTP check opens on',
    );
  });
});
