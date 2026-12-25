import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  addCheckVia,
  done,
  enc,
  form,
  makeApp,
  runCheck,
  type TestCtx,
} from './helpers';
import { sloStatus, sloTick, createSlo, SloError, type Slo } from '../src/slo';
import { sha256 } from '../src/auth';

describe('SLOs, error budgets and burn-rate alerts', () => {
  let ctx: TestCtx;
  let calls: any[];
  let api: Record<string, string>;
  let checkId: string;
  let orgId: string;
  const hook = async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const tick = () => done(sloTick({ db: ctx.db, cfg: ctx.cfg, fetch: hook }));
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const seed = async (good: number, bad: number, minutesAgo: number, spread = 0) => {
    const n = good + bad;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status)
       SELECT 'seed-' || gen_random_uuid(), 'r', now() - make_interval(mins => $3) - make_interval(mins => (i * $4::numeric / $5)::int), $1, $2, 'site', CASE WHEN i < $6 THEN 'failed' ELSE 'passed' END
       FROM generate_series(0, $5 - 1) i`,
      [checkId, orgId, minutesAgo, spread, n, bad],
    );
  };
  const slo = async (): Promise<Slo> =>
    (
      await ctx.db.query(
        `SELECT *, objective::float8 AS objective FROM slos ORDER BY created_at DESC LIMIT 1`,
      )
    ).rows[0];
  before(async () => {
    calls = [];
    ctx = await makeApp({}, hook);
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'slo', $1, 'admin', 'test')`,
      [sha256('cs_slo')],
    );
    api = { authorization: 'Bearer cs_slo' };
    await addCheckVia(ctx, { name: 'Site', slug: 'site', tags: 'prod' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    orgId = (await ctx.db.query(`SELECT org_id FROM checks WHERE id = $1`, [checkId])).rows[0]
      .org_id;
    await post('/alerts/channels', {
      name: 'hook',
      kind: 'webhook',
      url: 'https://hooks.test/slo',
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('validates and creates objectives (page and API)', async () => {
    assert.match(
      (await post('/slos', { name: '', objective: '99.9', window_days: '30' })).body,
      /name/,
    );
    assert.match(
      (await post('/slos', { name: 'x', objective: '100', window_days: '30' })).body,
      /between 0 and 100/,
    );
    assert.match(
      (await post('/slos', { name: 'x', objective: '99', window_days: '365' })).body,
      /1 to 90/,
    );
    const ch = (await ctx.db.query(`SELECT id FROM alert_channels`)).rows[0].id;
    assert.equal(
      (
        await post('/slos', {
          name: 'Site 99.9',
          scope: `check:${checkId}`,
          objective: '99.9',
          window_days: '30',
          channel_id: ch,
        })
      ).statusCode,
      302,
    );
    assert.match(
      (await post('/slos', { name: 'site 99.9', objective: '99', window_days: '7' })).body,
      /already an objective/,
    );
    assert.equal(
      (await post('/slos', { name: 'nope', objective: '99', window_days: '7' }, VIEWER)).statusCode,
      403,
    );
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/slos',
      headers: api,
      payload: { name: 'Prod tag', tag: 'prod', objective: 99, window_days: 7 },
    });
    assert.equal(r.statusCode, 201);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/org/slos',
          headers: api,
          payload: { name: 'bad', check: 'ghost', objective: 99, window_days: 7 },
        })
      ).statusCode,
      400,
    );
    await assert.rejects(
      createSlo(
        ctx.db,
        orgId,
        { name: 'two', objective: 99, window_days: 7, group_name: 'a', tag: 'b' },
        't',
      ),
      SloError,
    );
    await ctx.db.query(`DELETE FROM slos WHERE name = 'Prod tag'`);
  });

  it('computes SLI, budget and burn from runs, leaving maintenance out', async () => {
    await seed(1996, 4, 60 * 24 * 2, 60 * 24 * 10); // 4 failures in 2000 runs over ~10 days
    const s = await slo();
    const st = await sloStatus(ctx.db, s);
    assert.equal(st.total, 2000);
    assert.equal(st.bad, 4);
    assert.equal(st.sli, 99.8);
    assert.equal(st.budget_total, 2);
    assert.equal(st.budget_used_pct, 200);
    assert.equal(st.budget_left_pct, 0);
    assert.equal(st.state, 'breached');
    assert.equal(st.burn.window, 2);
    assert.equal(st.burn.h1, null, 'fewer than 3 runs in an hour is not enough to judge');
    await ctx.db.query(`UPDATE runs SET maintenance = true WHERE status = 'failed'`);
    assert.equal((await sloStatus(ctx.db, s)).bad, 0, 'maintenance runs are excluded');
    await ctx.db.query(`UPDATE runs SET maintenance = false`);
  });

  it('alerts on a fast burn once, and resolves when it passes', async () => {
    calls.length = 0;
    const changes: number[] = [];
    for (let i = 0; i < 4; i++) {
      await runCheck(ctx, 'site', { status: 'failed', error: 'down' });
      changes.push(await tick());
    }
    assert.deepEqual(changes, [0, 0, 1, 0], 'three runs are enough to judge by; then it is known');
    const fired = calls.filter((c) => c.url.includes('slo'));
    assert.equal(fired.length, 1, 'one alert, not one per run');
    assert.equal(fired[0].body.state, 'firing');
    assert.match(
      fired[0].body.message,
      /^\[FIRING\] SLO Site 99\.9: over the last hour the error budget burned \d+ times as fast as it may\. 0% of the 30-day budget is left \(objective 99\.9%\)\./,
    );
    assert.equal((await ctx.db.query(`SELECT level FROM slo_state`)).rows[0].level, 'fast');
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/slos', headers: ADMIN })).body,
      /fast burn/,
    );
    const api1 = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/slos', headers: api })
    ).json().slos[0];
    assert.equal(api1.burn_level, 'fast');
    assert.equal(api1.state, 'breached');
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '3 days' WHERE status = 'failed'`); // the burn is over
    await runCheck(ctx, 'site', { status: 'passed' });
    assert.equal(await tick(), 1);
    const ok = calls.filter((c) => c.url.includes('slo'));
    assert.equal(ok.length, 2);
    assert.equal(ok[1].body.state, 'ok');
    assert.match(ok[1].body.message, /^\[RESOLVED\] SLO Site 99\.9: .* It lasted \d+ s\./);
    assert.equal((await ctx.db.query(`SELECT level FROM slo_state`)).rows[0].level, 'ok');
    assert.ok(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM alert_events WHERE rule_name = 'SLO: Site 99.9'`,
        )
      ).rows[0].n >= 2,
      'recorded in the event log',
    );
  });

  it('is scoped to the team: another team cannot see or delete the objective', async () => {
    const id = (await slo()).id;
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'other'), 'o', $1, 'admin', 'test')`,
      [sha256('cs_other')],
    );
    const o = { authorization: 'Bearer cs_other' };
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/slos', headers: o })).json().slos
        .length,
      0,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'DELETE', url: `/api/v1/org/slos/${id}`, headers: o }))
        .statusCode,
      404,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'DELETE', url: `/api/v1/org/slos/${id}`, headers: api }))
        .statusCode,
      204,
    );
  });
});
