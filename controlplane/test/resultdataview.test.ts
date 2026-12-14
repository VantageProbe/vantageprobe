import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';

// Whatever a check type measured is on the check page's run, not only on the run's own page.
describe('the check page lists what a run measured, for a type with no card of its own', () => {
  let ctx: TestCtx;
  let checkId = '';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Port',
      slug: 'port',
      type: 'tcp',
      target: 'db.example.com:5432',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, extra)
       VALUES ('tcp-1', 'tcp-1', now() - interval '1 minute', $1, 't', 'passed', 12, $2, 'a1', $3)`,
      [checkId, c.org_id, JSON.stringify({ data: { connect_ms: 12, resolved_ip: '10.1.2.3' } })],
    );
  });
  after(async () => {
    await ctx.close();
  });
  it('shows the measured values', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}?run=tcp-1`, headers: ADMIN })
    ).body;
    assert.match(page, /What was measured/);
    assert.match(page, /10\.1\.2\.3/);
  });
});
