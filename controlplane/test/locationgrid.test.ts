import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { locationGrid } from '../src/locationgrid';

describe('every location at once', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  let failedUid = '';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    const ok = await runCheck(ctx, 'shop', { duration_ms: 300 });
    const bad = await runCheck(ctx, 'shop', {
      status: 'failed',
      error: 'HTTP 503',
      duration_ms: 900,
    });
    const row = (await ctx.db.query('SELECT check_id, org_id FROM runs LIMIT 1')).rows[0];
    checkId = row.check_id;
    orgId = row.org_id;
    // the two runs sit in the same stretch, 10 minutes ago; two more places ran then too: one failed with it, one passed
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '10 minutes'`);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, test_id, org_id, check_id, agent_id, status, duration_ms, ts, error)
       SELECT 'job-90000' || n, 'job-90000' || n, test_id, org_id, check_id, a, s, d, ts, NULL
         FROM runs, (VALUES (1, 'paris', 'failed', 800), (2, 'tokyo', 'passed', 200), (3, 'tokyo', 'passed', 220)) v(n, a, s, d)
        WHERE uid = $1`,
      [ok],
    );
    failedUid = bad;
  });
  after(async () => {
    await ctx?.close();
  });

  it('has one row per place and marks the stretch where several failed together', async () => {
    const to = new Date();
    const g = await locationGrid(ctx.db, orgId, checkId, new Date(to.getTime() - 3600_000), to, 12);
    assert.equal(g.rows.length, 3);
    // the places in trouble first
    assert.equal(g.rows[2].agent, 'tokyo');
    const local = g.rows.find((r) => r.agent !== 'paris' && r.agent !== 'tokyo')!;
    assert.equal(local.runs, 2);
    assert.equal(local.failed, 1);
    // a cell opens its failed run when it has one
    assert.equal(local.cells[0].uid, failedUid);
    assert.equal(g.rows.find((r) => r.agent === 'tokyo')!.p50, 210);
    assert.deepEqual(g.together, [local.cells[0].slot]);
  });

  it('is on the check page, and follows the period through its own address', async () => {
    const page = await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN });
    assert.match(page.body, /id="places"/);
    assert.match(page.body, /Run shown from/);
    assert.doesNotMatch(page.body, /data-allplaces/, 'the chart draws every agent itself');
    assert.match(page.body, /class="lg-c part tg"/);
    assert.match(page.body, /title="Several places failed together/);
    const now = Date.now();
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/grid?from=${now - 3 * 86400_000}&to=${now - 2 * 86400_000}`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, '', 'nothing ran then');
    const g = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/grid?range=1h`,
      headers: ADMIN,
    });
    assert.match(g.body, /class="lgrid"/);
    assert.match(g.body, /paris/);
  });

  it('is not there for a check of another team', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/checks/00000000-0000-0000-0000-000000000000/grid',
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 404);
  });

  it('is left out when one place ran', async () => {
    await ctx.db.query(`DELETE FROM runs WHERE agent_id IN ('paris','tokyo')`);
    const page = await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN });
    assert.doesNotMatch(page.body, /id="places"/);
    assert.doesNotMatch(page.body, /data-allplaces/);
  });
});
