import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas } from './dom';

describe('dashboard drilldown to a time window', () => {
  let ctx: TestCtx;
  let id: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout', interval_seconds: '300' });
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    await runCheck(ctx, 'checkout', {
      status: 'passed',
      duration_ms: 500,
      steps: { '0010 Open': 200, '0020 Pay': 300 },
    });
    await runCheck(ctx, 'checkout', {
      status: 'failed',
      duration_ms: 900,
      error: 'Pay button missing',
      steps: { '0010 Open': 210, '0020 Pay': 690 },
    });
  });
  after(async () => {
    await ctx.close();
  });
  const span = () =>
    `from=${encodeURIComponent(new Date(Date.now() - 1800_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`;

  it('sizes points to the check frequency and links each one to its window', async () => {
    await ctx.db.query(
      `UPDATE runs SET ts = now() - interval '25 minutes' WHERE status = 'passed'`,
    );
    const r = await get(`/dashboards?range=24h&check=${id}`);
    assert.match(r.body, /one point = 5 min/);
    assertHas(r.body, 'a[href^="/window?from="][href*="&to="][href*="&check="]');
    const wide = await get(`/dashboards?range=30d&check=${id}`);
    assert.match(wide.body, /one point = (2\.5|3|2) h|one point = [\d.]+ h/);
  });

  it('shows everything that happened in the window, for all checks and for one', async () => {
    const all = await get(`/window?${span()}`);
    assert.equal(all.statusCode, 200);
    assert.match(all.body, /By check/);
    assert.match(all.body, /Pay button missing/);
    assert.match(all.body, /50%/);
    assert.match(all.body, /Focus on this check/);
    const one = await get(`/window?${span()}&check=${id}`);
    assert.match(one.body, /By agent/);
    assert.match(one.body, /Steps in this window/);
    assert.match(one.body, /0020 Pay/);
    assert.match(one.body, /Every run in this window/);
    assert.match(one.body, /Later/);
  });

  it('rejects bad or huge windows and handles an empty one', async () => {
    assert.equal((await get('/window?from=x&to=y')).statusCode, 400);
    assert.equal(
      (await get(`/window?from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z`)).statusCode,
      400,
    );
    assert.equal(
      (await get('/window?from=2020-01-01T00:00:00Z&to=2020-01-01T01:00:00Z')).statusCode,
      200,
    );
  });

  it('includes alerts and maintenance that overlap the window', async () => {
    await ctx.db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered) VALUES ('Check failing','checkout','local','firing','[FIRING] Check failing',true)`,
    );
    await ctx.db.query(
      `INSERT INTO maintenance_windows (name, starts_at, ends_at) VALUES ('Patch night', now() - interval '1 hour', now() + interval '1 hour')`,
    );
    const r = await get(`/window?${span()}&check=${id}`);
    assert.match(r.body, /\[FIRING\] Check failing/);
    assert.match(r.body, /Patch night/);
  });
});
