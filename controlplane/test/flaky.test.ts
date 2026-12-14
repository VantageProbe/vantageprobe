import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { assertHas, assertText } from './dom';

describe('flakiness', () => {
  let ctx: TestCtx;
  let flakyId: string;
  let seq = 900;
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const run = async (
    checkId: string,
    minsAgo: number,
    status: 'passed' | 'failed',
    retry: number,
    maintenance = false,
  ) => {
    const uid = `job-${++seq}`;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, target, status, duration_ms, retry, maintenance)
      VALUES ($1,$1, now() - make_interval(mins => $2), $3, (SELECT id FROM agents LIMIT 1), 'local', 'hq', 'x', 'x', 'https://x.test', $4, 100, $5, $6)`,
      [uid, minsAgo, checkId, status, retry, maintenance],
    );
    return uid;
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Wobbly login', slug: 'wobbly', cfg_retries: '2' });
    await addCheckVia(ctx, { name: 'Solid homepage', slug: 'solid', cfg_retries: '2' });
    flakyId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'wobbly'`)).rows[0].id;
    const solid = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'solid'`)).rows[0].id;
    for (let i = 0; i < 6; i++) await run(flakyId, 10 + i, 'passed', 0); // clean passes
    await run(flakyId, 20, 'passed', 1);
    await run(flakyId, 21, 'passed', 2);
    await run(flakyId, 22, 'passed', 1); // flaky: passed after a retry
    await run(flakyId, 23, 'failed', 2); // failed even after retries: a failure, not flakiness
    await run(flakyId, 24, 'passed', 1, true); // during maintenance: left out
    await run(flakyId, 60 * 24 * 10, 'passed', 1); // 10 days ago: outside the 7 day window
    for (let i = 0; i < 8; i++) await run(solid, 5 + i, 'passed', 0);
  });
  after(async () => {
    await ctx.close();
  });

  it('counts runs that passed only after a retry, within 7 days and outside maintenance', async () => {
    const body = (await get('/checks')).body;
    assert.match(body, /Wobbly login[\s\S]{0,400}flaky 30%/, '3 of 10 runs');
    assertHas(body, '[title^="3 of 10 runs in the last 7 days passed only after a retry"]');
    assert.doesNotMatch(
      body.split('Solid homepage')[1] ?? '',
      /flaky \d/,
      'a clean check shows nothing',
    );
  });

  it('shows it on the check page, and shows nothing when retries are off so there is nothing to measure', async () => {
    const body = (await get(`/checks/${flakyId}`)).body;
    // the same 3 of 10 the checks list shows: the run in maintenance and the one from 10 days ago are not in the last 24 hours' count
    assertText(body, '30% Flaky, last 24 h');
    await addCheckVia(ctx, { name: 'No retries', slug: 'noretry' });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'noretry'`)).rows[0].id;
    assert.doesNotMatch((await get(`/checks/${id}`)).body, /flaky/i);
  });

  it('labels a run that needed retries', async () => {
    const flakyUid = (
      await ctx.db.query(
        `SELECT uid FROM runs WHERE check_id = $1 AND status = 'passed' AND retry = 2 AND NOT maintenance`,
        [flakyId],
      )
    ).rows[0].uid;
    assert.match((await get(`/runs/${flakyUid}`)).body, /passed on retry 2/);
    const failedUid = (
      await ctx.db.query(`SELECT uid FROM runs WHERE check_id = $1 AND status = 'failed'`, [
        flakyId,
      ])
    ).rows[0].uid;
    assert.match((await get(`/runs/${failedUid}`)).body, /failed after retry 2/);
  });

  it('reaches the dashboard, the SLA report (page, CSV and API), the stats API and metrics', async () => {
    assertHas(
      (await get('/dashboards?range=7d')).body,
      '[title="Passed only after a retry"] .chip.warn',
      '3',
    );
    const month = new Date().toISOString().slice(0, 7);
    const sla = await get(`/sla?month=${month}`);
    assertText(
      sla.body,
      /Wobbly login[\s\S]{0,900}\d+(\.\d)?%/,
      'a rounded percentage, never 36.364%',
    );
    assert.doesNotMatch(sla.body, /chip warn">\d+\.\d{2,}%/);
    const csv = (await get(`/sla.csv?month=${month}&target=99`)).body;
    assert.match(csv.split('\r\n')[0], /,flaky_pct$/);
    assert.match(
      csv,
      /Wobbly login,http,,[\d-]+,\d+,\d+,[\d.]+,99,no,\d+,[\d.]+,[\d.]+,\d*,\d*,1,[\d.]+\r\n/,
    );
    const t = 'cs_flaky_token';
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'f', $1, 'viewer', 't')`,
      [sha256(t)],
    );
    const h = { authorization: `Bearer ${t}` };
    const stats = (await get(`/api/v1/org/checks/${flakyId}/stats?window=7d`, h)).json();
    assert.equal(stats.overall.flaky_runs, 3);
    assert.equal(stats.overall.flaky_pct, 30);
    assert.equal(stats.overall.runs, 10);
    const from = new Date(Date.now() - 7 * 86400_000).toISOString(),
      to = new Date(Date.now() + 3600_000).toISOString(); // the same 7 days, whatever day of the month it is
    const api = (await get(`/api/v1/org/sla?from=${from}&to=${to}&target=99`, h)).json();
    const row = api.checks.find((c: { slug: string }) => c.slug === 'wobbly');
    assert.equal(row.flaky_runs, 3);
    assert.equal(row.flaky_pct, 30);
    assert.match(
      (await get('/api/v1/org/metrics', h)).body,
      /vantageprobe_check_flaky_ratio\{team="main",check="wobbly",window="7d"\} 0\.3\b/,
    );
  });
});
