import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { parseWindow, windowStats } from '../src/checkwindow';
import { checkSeriesMulti } from '../src/chartdata';
import { stepsCard } from '../src/pages.runblocks';
import { p95Of } from '../src/views';
import { usualSteps } from '../src/why';
import type { RunRow } from '../src/dbtypes';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

describe('the period a check page shows', () => {
  it('reads a quick range, a picked stretch, and falls back to the last day', () => {
    const r = parseWindow({ range: '7d' }, NOW);
    assert.equal(r.range, '7d');
    assert.equal(r.label, 'last 7 days');
    assert.equal(NOW - r.from.getTime(), 7 * 86400_000);
    const s = parseWindow({ from: String(NOW - 7200_000), to: String(NOW - 3600_000) }, NOW);
    assert.equal(s.range, null);
    assert.equal(s.to.getTime() - s.from.getTime(), 3600_000);
    // a stretch ending in the future ends now
    assert.equal(
      parseWindow({ from: String(NOW - 3600_000), to: String(NOW + 9e9) }, NOW).to.getTime(),
      NOW,
    );
    for (const bad of [
      {},
      { range: '2w' },
      { from: 'x', to: 'y' },
      { from: String(NOW), to: String(NOW - 1) }, // backwards
      { from: String(NOW - 30_000), to: String(NOW) }, // under a minute
      { from: String(NOW - 400 * 86400_000), to: String(NOW) }, // over a year
    ]) {
      const w = parseWindow(bad, NOW);
      assert.equal(w.range, '24h', JSON.stringify(bad));
      assert.equal(w.label, 'last 24 h');
    }
  });

  it('greys a 95th percentile from fewer than 20 runs, and says why', () => {
    assert.doesNotMatch(p95Of(500, 20).s, /few/);
    assert.match(p95Of(500, 3).s, /class="few"[^>]*From only 3 runs/);
    assert.equal(p95Of(null, 3).s, '–');
  });
});

describe('check page numbers, layers and the usual time of each step', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  let agent: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const run = async (
    uid: string,
    minsAgo: number,
    status: string,
    phases: Record<string, number>,
    extra: { manual?: boolean; maintenance?: boolean } = {},
  ) => {
    const total = Object.values(phases).reduce((a, b) => a + b, 0);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, target, status, duration_ms, manual, maintenance, suite)
       VALUES ($1,$1, now() - make_interval(mins => $2), $3,$4,'local','hq','site','Site','https://x.test',$5,$6,$7,$8,'http')`,
      [uid, minsAgo, checkId, agent, status, total, !!extra.manual, !!extra.maintenance],
    );
    for (const [step, ms] of Object.entries(phases))
      await ctx.db.query(
        'INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,$2,$3, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))',
        [uid, step, ms],
      );
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site', type: 'http', target: 'https://x.test' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    orgId = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    // yesterday: 12 ordinary runs (wait 100 ms), two days ago one more; the last hour: a slow one, a failure, and runs that do not count
    for (let i = 0; i < 12; i++)
      await run(`u-${i}`, 120 + i * 60, 'passed', { dns: 10, connect: 20, wait: 100 });
    await run('u-old', 2 * 1440 + 30, 'passed', { dns: 10, connect: 20, wait: 100 });
    await run('u-slow', 10, 'passed', { dns: 12, connect: 21, wait: 400 });
    await run('u-fail', 20, 'failed', { dns: 10 });
    await run('u-manual', 5, 'failed', { dns: 10 }, { manual: true });
    await run('u-maint', 6, 'failed', { dns: 10 }, { maintenance: true });
  });
  after(async () => {
    await ctx.close();
  });

  it('counts the window by the usual rule: no runs by hand, none in maintenance', async () => {
    const day = await windowStats(db(), orgId, checkId, parseWindow({ range: '24h' }));
    assert.deepEqual([day.runs, day.passed, day.timed], [14, 13, 13]);
    const hour = await windowStats(db(), orgId, checkId, parseWindow({ range: '1h' }));
    assert.deepEqual([hour.runs, hour.passed], [2, 1]);
    assert.equal(hour.p50, 433);
    const week = await windowStats(db(), orgId, checkId, parseWindow({ range: '7d' }));
    assert.equal(week.runs, 15);
  });

  it('names the period on the page and follows the range in the address', async () => {
    const plain = (await get(`/checks/${checkId}`)).body;
    assert.match(plain, /Success, last 24 h \(14 runs\)/);
    assert.match(plain, /95th percentile, last 24 h/);
    assert.match(plain, /data-rangepart="kpis"/);
    const hour = (await get(`/checks/${checkId}?range=1h`)).body;
    assert.match(hour, /Success, last hour \(2 runs\)/);
    // 1 passed run: a 95th percentile is shown, greyed
    assert.match(hour, /class="few"/);
    assert.match((await get(`/checks/${checkId}?range=nonsense`)).body, /last 24 h/);
  });

  it('draws the phases of one place as layers under the run, with the names the page uses', async () => {
    const part = await checkSeriesMulti(
      db(),
      orgId,
      checkId,
      new Date(Date.now() - 86400_000),
      new Date(),
      ['total', 'step:dns', 'step:connect', 'step:wait'],
      'local',
      'http',
    );
    const by = Object.fromEntries(part.series.map((s) => [s.id.split('|')[0], s]));
    assert.equal(by['total'].stack, undefined);
    assert.equal(by['step:dns'].stack, true);
    assert.equal(by['step:dns'].label, 'DNS lookup');
    assert.equal(by['step:wait'].label, 'Wait for the server');
    // without one place, or for a kind of check whose figures are not parts of the run, nothing is stacked
    const all = await checkSeriesMulti(
      db(),
      orgId,
      checkId,
      new Date(Date.now() - 86400_000),
      new Date(),
      ['total', 'step:dns', 'step:wait'],
      undefined,
      'http',
    );
    assert.ok(all.series.every((s) => !s.stack));
    const ping = await checkSeriesMulti(
      db(),
      orgId,
      checkId,
      new Date(Date.now() - 86400_000),
      new Date(),
      ['total', 'step:dns', 'step:wait'],
      'local',
      'ping',
    );
    assert.ok(ping.series.every((s) => !s.stack));
    // the series endpoint does the same for this check
    const api = (
      await get(
        `/checks/${checkId}/series?from=${new Date(Date.now() - 86400_000).toISOString()}&to=${new Date().toISOString()}&metric=total&metric=step:dns&metric=step:wait&agent=local`,
      )
    ).json();
    assert.ok(api.series.some((s: { stack?: boolean }) => s.stack));
  });

  it('puts the usual time of each step beside this run, and marks the step that grew', async () => {
    const usual = Object.fromEntries(await usualSteps(db(), checkId, agent));
    assert.equal(usual.wait, 100);
    assert.equal(usual.TOTAL, 130);
    const r = { suite: 'http', duration_ms: 433 } as RunRow;
    const card = stepsCard(
      {
        steps: [
          { step: 'dns', ms: 12 },
          { step: 'connect', ms: 21 },
          { step: 'wait', ms: 400 },
        ] as never,
        perf: [],
        hops: [],
        requests: [],
        files: { shots: [], videos: [], traces: [] },
        usual,
      },
      r,
    ).toString();
    assert.match(card, /<th class="n"[^>]*>Usual<\/th>/);
    assert.match(card, /class="n delta bad">\+300 ms/); // 400 against 100: a real change
    assert.match(card, /class="n delta mut">\+2 ms/); // 12 against 10: noise
    assert.match(card, /92%/); // the wait's share of the run
    // without history there is no usual column, and nothing invented
    const bare = stepsCard(
      {
        steps: [
          { step: 'dns', ms: 12 },
          { step: 'wait', ms: 400 },
        ] as never,
        perf: [],
        hops: [],
        requests: [],
        files: { shots: [], videos: [], traces: [] },
      },
      r,
    ).toString();
    assert.doesNotMatch(bare, /Usual/);
  });

  const db = () => ctx.db;
});
