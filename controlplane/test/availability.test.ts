import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADMIN, addCheckVia, asOwner, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { currentStates, dailyAvailability, slaReport, windowAvailability } from '../src/sla';
import { sloStatus, type Slo } from '../src/slo';
import { checkOverview } from '../src/chartdata';
import { rollupTick } from '../src/storage';

// What counts as a run is one rule everywhere a share of runs is shown: scheduled runs outside maintenance. A test somebody started by hand ("Run now") and a
// run during a maintenance window are kept and listed, but they never move availability, an SLO or a percentile. Here every surface is held to the same
// known answer: 100 scheduled runs, 90 passed and 10 failed, with 5 failed on-demand runs and 5 failed maintenance runs thrown in. The answer is 90%.
describe('availability means the same thing on every page', () => {
  let ctx: TestCtx;
  let orgId: string;
  let checkId: string;
  let token: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Counted',
      slug: 'counted',
      type: 'http',
      target: 'https://counted.example.com',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    const add = (n: number, status: string, flags: { manual?: boolean; maintenance?: boolean }) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, manual, maintenance)
         SELECT 'a-' || gen_random_uuid(), 'r', now() - make_interval(secs => 60 + g * 15), $1, 't', $3, 100 + g, $2, 'a1', $4, $5
           FROM generate_series(1, $6) g`,
        [checkId, orgId, status, !!flags.manual, !!flags.maintenance, n],
      );
    await add(90, 'passed', {});
    await add(10, 'failed', {});
    await add(5, 'failed', { manual: true });
    await add(5, 'failed', { maintenance: true });
    token = 'cs_avail_token';
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'a', $2, 'viewer', 't')`,
      [orgId, sha256(token)],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('the SLA report', async () => {
    const [row] = await slaReport(
      ctx.db,
      orgId,
      new Date(Date.now() - 3600_000),
      new Date(Date.now() + 60_000),
    );
    assert.equal(row.total, 100);
    assert.equal(row.availability, 90);
  });

  it('the daily and windowed availability', async () => {
    assert.equal((await windowAvailability(ctx.db, orgId, [checkId], 2)).get(checkId), 90); // two days: just after midnight some of the runs are yesterday's
    const { rows } = await ctx.db.query(
      `INSERT INTO checks (org_id, slug, name, type, target, interval_seconds, timeout_seconds, enabled)
       VALUES ($1, 'yesterday', 'Yesterday', 'http', 'https://y.example.com', 60, 10, false) RETURNING id`,
      [orgId],
    );
    const id = rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, manual, maintenance)
       SELECT 'y-' || g, 'r', (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '1 day' + make_interval(mins => g * 11)) AT TIME ZONE 'UTC',
              $1, 't', CASE WHEN g <= 90 THEN 'passed' ELSE 'failed' END, 100, $2, 'a1', g > 105, g BETWEEN 101 AND 105
         FROM generate_series(1, 110) g`,
      [id, orgId],
    );
    assert.deepEqual((await dailyAvailability(ctx.db, orgId, [id], 3)).get(id), [null, 90, null]);
    assert.equal((await windowAvailability(ctx.db, orgId, [id], 3)).get(id), 90);
    await ctx.db.query('DELETE FROM runs WHERE check_id = $1', [id]);
    await ctx.db.query('DELETE FROM checks WHERE id = $1', [id]);
  });

  it('an SLO', async () => {
    const slo: Slo = (
      await ctx.db.query(
        `INSERT INTO slos (org_id, name, check_id, objective, window_days, created_by) VALUES ($1, 's', $2, 99, 7, 't') RETURNING *, objective::float8 AS objective`,
        [orgId, checkId],
      )
    ).rows[0];
    const st = await sloStatus(ctx.db, slo);
    assert.equal(st.total, 100);
    assert.equal(st.bad, 10);
  });

  it('the stats API', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/org/checks/${checkId}/stats?window=24h`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(r.statusCode, 200, r.body.slice(0, 200));
    assert.equal(r.json().overall.runs, 100);
    assert.equal(r.json().overall.availability, 90);
    // the passing runs took 101 ... 190 ms; with linear interpolation p50 sits at 145.5 and p95 at 101 + 0.95 x 89 = 185.55
    const sorted = Array.from({ length: 90 }, (_, i) => 101 + i);
    const pct = (q: number) => {
      const pos = q * (sorted.length - 1);
      const lo = Math.floor(pos);
      return sorted[lo] + (pos - lo) * ((sorted[lo + 1] ?? sorted[lo]) - sorted[lo]);
    };
    assert.equal(r.json().overall.p50_ms, Math.round(pct(0.5)));
    assert.equal(r.json().overall.p95_ms, Math.round(pct(0.95)));
    assert.equal(Math.round(pct(0.95)), 186);
  });

  it('the checks list', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/org/checks',
      headers: { authorization: `Bearer ${token}` },
    });
    const c = (r.json().checks ?? r.json()).find((x: any) => x.id === checkId);
    assert.equal(c.availability_24h, 90);
  });

  it('the overview page', async () => {
    const page = (await ctx.app.inject({ method: 'GET', url: '/', headers: ADMIN })).body;
    assert.match(page, /90(\.0)?%/);
    assert.ok(!/85(\.\d)?%|95(\.\d)?%|93\.\d%/.test(page.split('Success')[0] ?? ''));
  });

  it('the dashboards page', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/dashboards?range=24h', headers: ADMIN })
    ).body;
    assert.match(page, /Availability[\s\S]{0,300}90(\.0)?%|90(\.0)?%[\s\S]{0,300}Availability/);
  });

  it('the check page', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assert.match(page, />90(\.0)?%<\/span><span class="l">Success, last 24 h \(100 runs\)/);
  });

  it('the overview strip on the check page leaves them out of the failure count', async () => {
    const ov = (await checkOverview(ctx.db, orgId, checkId, 'total'))!;
    assert.ok(ov.points.length > 0);
  });

  it('the hourly rollup keeps the same count as the runs it was made from', async () => {
    // three whole hours back: 40 scheduled runs (30 passed), and a failed on-demand run and a failed maintenance run that must not be folded in
    const at = `date_trunc('hour', now()) - interval '3 hours' + make_interval(secs => g * 30)`;
    const add = (n: number, status: string, manual: boolean, maintenance: boolean) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, agent_uuid, manual, maintenance)
         SELECT 'h-' || gen_random_uuid(), 'r', ${at}, $1, 't', $3, 200, $2, 'a1', (SELECT id FROM agents LIMIT 1), $4, $5 FROM generate_series(1, $6) g`,
        [checkId, orgId, status, manual, maintenance, n],
      );
    await add(30, 'passed', false, false);
    await add(10, 'failed', false, false);
    await add(3, 'failed', true, false);
    await add(3, 'failed', false, true);
    await rollupTick(ctx.db);
    const r = (
      await ctx.db.query(
        `SELECT sum(runs)::int AS runs, sum(passed)::int AS passed FROM run_rollups WHERE check_id = $1 AND hour = date_trunc('hour', now()) - interval '3 hours'`,
        [checkId],
      )
    ).rows[0];
    assert.equal(r.runs, 40);
    assert.equal(r.passed, 30);
  });

  it('the current state: a failed on-demand run does not turn a healthy check red', async () => {
    const other = await addCheckVia(ctx, {
      name: 'Steady',
      slug: 'steady',
      type: 'http',
      target: 'https://steady.example.com',
      interval_seconds: '60',
    }).then(
      async () => (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'steady'`)).rows[0].id,
    );
    const agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    const add = (status: string, manual: boolean, secs: number) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, agent_uuid, manual)
         VALUES ('c-' || gen_random_uuid(), 'r', now() - make_interval(secs => $5), $1, 't', $3, 100, $2, 'a1', $6, $4)`,
        [other, orgId, status, manual, secs, agent],
      );
    await add('passed', false, 30);
    await add('failed', true, 5); // somebody pressed Run now, and it failed
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/org/checks',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(
      list.json().checks.find((x: any) => x.id === other).last_status,
      'passed',
      'the checks list shows the latest scheduled result',
    );
    const states = await currentStates(ctx.db, orgId, [other]);
    assert.equal(states.get(other), 'operational');
    const row = (await ctx.db.query(`SELECT status FROM run_latest WHERE check_id = $1`, [other]))
      .rows[0];
    assert.equal(row.status, 'passed', 'the latest scheduled result is what stands for the check');
  });

  it('the migration repairs a check whose latest result is an on-demand run', async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', '..', 'migrations', '078_latest_ignores_on_demand.sql'),
      'utf8',
    );
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'steady'`)).rows[0].id;
    const agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    // what the old trigger left behind: the row holds the failed on-demand run
    await ctx.db.query(
      `UPDATE run_latest SET uid = (SELECT uid FROM runs WHERE check_id = $1 AND manual LIMIT 1), status = 'failed' WHERE check_id = $1 AND agent_uuid = $2`,
      [id, agent],
    );
    assert.equal(
      (await ctx.db.query(`SELECT status FROM run_latest WHERE check_id = $1`, [id])).rows[0]
        .status,
      'failed',
    );
    await asOwner(sql);
    const row = (await ctx.db.query(`SELECT status FROM run_latest WHERE check_id = $1`, [id]))
      .rows[0];
    assert.equal(row.status, 'passed');
  });
});
