import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { rangeOf, usualBand } from '../src/usualband';

describe('usual range', () => {
  it('is two robust deviations either side of the median, never narrower than 15%', () => {
    assert.deepEqual(rangeOf({ med: 400, mad: 50, n: 50 }), [252, 548]);
    // a very steady check still has a band one can see
    assert.deepEqual(rangeOf({ med: 400, mad: 0, n: 50 }), [340, 460]);
    // and never below zero
    assert.equal(rangeOf({ med: 100, mad: 80, n: 50 })[0], 0);
  });
});

describe('usual range on the chart', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  let agent: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    const uid = await runCheck(ctx, 'shop', { duration_ms: 300 });
    const r = (
      await ctx.db.query('SELECT check_id, org_id, agent_id FROM runs WHERE uid = $1', [uid])
    ).rows[0];
    checkId = r.check_id;
    orgId = r.org_id;
    agent = r.agent_id;
    // two days of history, every 20 minutes, around 300 ms; then a slow run in the last hour
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, test_id, org_id, check_id, agent_id, agent_uuid, status, duration_ms, ts)
       SELECT 'job-8' || g, 'job-8' || g, test_id, org_id, check_id, agent_id, agent_uuid, 'passed', 280 + (g % 5) * 10,
              now() - interval '1 day' - g * interval '20 minutes'
         FROM runs, generate_series(1, 144) g WHERE uid = $1`,
      [uid],
    );
    await ctx.db.query(
      `UPDATE runs SET ts = now() - interval '30 minutes', duration_ms = 2500 WHERE uid = $1`,
      [uid],
    );
  });
  after(async () => {
    await ctx?.close();
  });

  it('learns each hour of the day from the fortnight before the period', async () => {
    const to = new Date();
    const from = new Date(to.getTime() - 86400_000);
    const b = await usualBand(ctx.db, orgId, checkId, agent, agent, from, to);
    assert.ok(b);
    assert.ok(b.pts.length === 24 || b.pts.length === 25, String(b.pts.length)); // one step per hour, the first one partly in the period
    for (const [, lo, hi] of b.pts) {
      assert.ok(lo < 300 && hi > 300 && hi < 400, `${lo}-${hi}`);
    }
    assert.equal(b.alert, undefined, 'no rule, no alert line');
    assert.match(b.basis, /14 days before this period/);
  });

  it('is sent with the chart data and carries the alert limit once a rule covers the check', async () => {
    const now = Date.now();
    const url = `/checks/${checkId}/series?from=${new Date(now - 86400_000).toISOString()}&to=${new Date(now).toISOString()}&metric=total`;
    const a = (await ctx.app.inject({ method: 'GET', url, headers: ADMIN })).json();
    assert.equal(a.usual.series, agent);
    const page = await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN });
    assert.match(page.body, /href="\/alerts\/rules\/new\?template=slow&amp;check=/);
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, threshold, consecutive, org_id) VALUES ('slow', 'duration_anomaly', 4, 3, $1)`,
      [orgId],
    );
    const b = (await ctx.app.inject({ method: 'GET', url, headers: ADMIN })).json();
    assert.equal(b.usual.alert.length, b.usual.pts.length);
    assert.ok(b.usual.alert.every((v: number, i: number) => v >= b.usual.pts[i][2]));
    const page2 = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}`,
      headers: ADMIN,
    });
    assert.doesNotMatch(page2.body, /template=slow/);
  });

  it('is not drawn for a check with too little history', async () => {
    await ctx.db.query(
      `DELETE FROM runs WHERE uid LIKE 'job-8%' AND uid NOT IN (SELECT uid FROM runs WHERE uid LIKE 'job-8%' ORDER BY uid LIMIT 20)`,
    );
    const to = new Date();
    assert.equal(
      await usualBand(ctx.db, orgId, checkId, agent, agent, new Date(to.getTime() - 86400_000), to),
      null,
    );
  });
});
