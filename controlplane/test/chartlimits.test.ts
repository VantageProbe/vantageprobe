import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { alertLimits } from '../src/charts';

describe('where an alert would fire, on the response time chart', () => {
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
    await addCheckVia(ctx, {
      name: 'Other',
      slug: 'other',
      type: 'http',
      target: 'https://b.test',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query(`SELECT id, org_id FROM checks WHERE slug = 'web'`)).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    const other = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'other'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'l-' || g, 'r', now() - make_interval(mins => g * 5), $1, 't', 'passed', 300 + g, $2, 'a1' FROM generate_series(1, 20) g`,
      [checkId, orgId],
    );
    const rule = (name: string, check: string | null, kind: string, t: number, on = true) =>
      ctx.db.query(
        `INSERT INTO alert_rules (name, check_id, kind, threshold, org_id, enabled) VALUES ($1, $2, $3, $4, $5, $6)`,
        [name, check, kind, t, orgId, on],
      );
    await rule('slow here', checkId, 'duration_over_ms', 800);
    await rule('slow everywhere', null, 'duration_over_ms', 2500);
    await rule('slow elsewhere', other, 'duration_over_ms', 111);
    await rule('off', checkId, 'duration_over_ms', 222, false);
    await rule('failures', checkId, 'consecutive_failures', 3);
  });
  after(async () => {
    await ctx.close();
  });
  it('lists the enabled "slower than" rules of this check and of the whole team, and no others', async () => {
    assert.deepEqual(await alertLimits(ctx.db, orgId, checkId), [
      { value: 800, label: 'Alert above 800 ms' },
      { value: 2500, label: 'Alert above 2.5 s' },
    ]);
  });
  it('puts them on the chart of the check page', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assert.match(page, /&quot;limits&quot;:\[\{&quot;value&quot;:800/);
    assert.doesNotMatch(page, /&quot;value&quot;:111/);
  });
});
