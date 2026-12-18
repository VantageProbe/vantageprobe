import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import {
  dailyRollupTick,
  evidenceTick,
  rollupTick,
  sketchBackfillTick,
  sketchBucket,
  sketchQuantile,
  trendSeries,
} from '../src/storage';
import { retentionTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

describe('storage: rollups, evidence policy, cap', () => {
  let ctx: TestCtx;
  let api: Record<string, string>;
  let checkId: string;
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'st', $1, 'viewer', 'test')`,
      [sha256('cs_st')],
    );
    api = { authorization: 'Bearer cs_st' };
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('rolls finished hours up, idempotently, and the rollup outlives the raw runs', async () => {
    await runCheck(ctx, 'site', { duration_ms: 100 });
    await runCheck(ctx, 'site', { status: 'failed', error: 'x', duration_ms: 300 });
    await runCheck(ctx, 'site', { duration_ms: 200 });
    await ctx.db.query(
      `UPDATE runs SET ts = date_trunc('hour', now()) - interval '100 days' + (random() * interval '30 minutes')`,
    ); // all land in one old hour
    const hour = (await ctx.db.query(`SELECT date_trunc('hour', min(ts)) AS h FROM runs`)).rows[0]
      .h;
    await ctx.db.query(`UPDATE runs SET ts = $1::timestamptz + interval '10 minutes'`, [hour]);
    assert.equal(await rollupTick(ctx.db), 1);
    assert.equal(await rollupTick(ctx.db), 0, 'a second pass rewrites nothing'); // again: no duplicates
    const row = (await ctx.db.query(`SELECT * FROM run_rollups WHERE check_id = $1`, [checkId]))
      .rows;
    assert.equal(row.length, 1);
    assert.deepEqual(
      [row[0].runs, row[0].passed, row[0].dur_max_ms, row[0].dur_avg_ms],
      [3, 2, 200, 150], // the times are of the runs that passed (100 and 200 ms): the failed 300 ms run is a failure, not a slow answer
    );
    const out = await retentionTick(ctx.db, ctx.cfg); // 100-day-old runs are past the 90-day retention
    assert.equal(out.runs, 3);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM run_rollups`)).rows[0].n,
      1,
      'summary survives',
    );
    const t = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/checks/${checkId}/trend?days=365`,
        headers: api,
      })
    ).json();
    assert.equal(t.series.length, 1);
    assert.deepEqual(
      [t.series[0].runs, t.series[0].availability, t.series[0].max_ms],
      [3, 66.67, 200],
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/v1/org/checks/${checkId}/trend?days=0`,
          headers: api,
        })
      ).statusCode,
      400,
    );
  });

  it('keeps a daily tier after the hourly rows go, with no gap or double count at the seam', async () => {
    const agent = (await ctx.db.query(`SELECT id FROM agents LIMIT 1`)).rows[0]?.id;
    const org = (await ctx.db.query(`SELECT org_id FROM checks WHERE id = $1`, [checkId])).rows[0]
      .org_id;
    await ctx.db.query(`DELETE FROM run_rollups WHERE check_id = $1`, [checkId]);
    await ctx.db.query(`DELETE FROM run_rollups_daily WHERE check_id = $1`, [checkId]);
    // days 10..5 ago: two hours each (10 + 20 runs, 1 failure in the second hour)
    for (let d = 10; d >= 5; d--)
      for (const [h, runs, passed, avg] of [
        [3, 10, 10, 100],
        [4, 20, 19, 200],
      ] as const)
        await ctx.db.query(
          `INSERT INTO run_rollups (org_id, check_id, agent_uuid, hour, runs, passed, dur_avg_ms, dur_p95_ms, dur_max_ms)
           VALUES ($1,$2,$3,(date_trunc('day', now() AT TIME ZONE 'UTC') - make_interval(days => $4) + make_interval(hours => $5)) AT TIME ZONE 'UTC',$6,$7,$8,$9,$10)`,
          [org, checkId, agent, d, h, runs, passed, avg, avg * 2, avg * 3],
        );
    assert.ok((await dailyRollupTick(ctx.db)) >= 6);
    assert.equal(await dailyRollupTick(ctx.db), 0, 'a second pass rewrites nothing'); // again: no duplicates
    // a late run lands in the newest hour, which the hourly pass still redoes: its day is rebuilt
    await ctx.db.query(
      `UPDATE run_rollups SET runs = runs + 1, passed = passed + 1 WHERE check_id = $1 AND hour = (SELECT max(hour) FROM run_rollups)`,
      [checkId],
    );
    assert.equal(await dailyRollupTick(ctx.db), 1, 'the day still open to late runs is rebuilt');
    assert.equal(
      (
        await ctx.db.query(
          `SELECT runs FROM run_rollups_daily WHERE check_id = $1 ORDER BY day DESC LIMIT 1`,
          [checkId],
        )
      ).rows[0].runs,
      31,
    );
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM run_rollups_daily WHERE check_id = $1`, [
          checkId,
        ])
      ).rows[0].n,
      6,
    );
    const before = await trendSeries(ctx.db, checkId, 30);
    assert.equal(before.length, 6);
    assert.deepEqual(
      [before[0].runs, before[0].passed, before[0].avg_ms, before[0].p95_ms, before[0].max_ms],
      [30, 29, 167, 400, 600], // weighted average (10*100 + 20*200) / 30
    );
    // hourly rows for the oldest three days are dropped by retention: the series is unchanged
    await ctx.db.query(
      `DELETE FROM run_rollups WHERE check_id = $1 AND hour < now() - interval '7 days'`,
      [checkId],
    );
    const after = await trendSeries(ctx.db, checkId, 30);
    assert.deepEqual(
      after.map((r) => [r.day.toISOString(), r.runs, r.passed]),
      before.map((r) => [r.day.toISOString(), r.runs, r.passed]),
    );
    // asking for fewer days narrows the window
    assert.equal((await trendSeries(ctx.db, checkId, 7)).length, 3);
  });

  it('drops evidence of passing runs early, keeps failures longer, and removes orphans', async () => {
    const mk = async (uid: string, status: string | null, ageDays: number, size = 10) => {
      const d = path.join(ctx.cfg.artifactDir, uid);
      await fsp.mkdir(d, { recursive: true });
      await fsp.writeFile(path.join(d, 'f.bin'), Buffer.alloc(size));
      const t = new Date(Date.now() - ageDays * 86400_000);
      await fsp.utimes(d, t, t);
      if (status)
        await ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, report_path, results_path)
           VALUES ($1,$1,now(),$2,'site',$3,$4,$1)`,
          [uid, checkId, status, `${uid}/html/index.html`],
        );
    };
    await mk('job-p-new', 'passed', 1);
    await mk('job-p-old', 'passed', 3);
    await mk('job-f-old', 'failed', 3);
    await mk('job-f-ancient', 'failed', 20);
    const r = await evidenceTick(ctx.db, ctx.cfg);
    const left = new Set(await fsp.readdir(ctx.cfg.artifactDir));
    assert.deepEqual(
      [
        left.has('job-p-new'),
        left.has('job-p-old'),
        left.has('job-f-old'),
        left.has('job-f-ancient'),
      ],
      [true, false, true, false],
    );
    assert.equal(r.removed, 2);
    const paths = Object.fromEntries(
      (
        await ctx.db.query<{
          uid: string;
          report_path: string | null;
          results_path: string | null;
        }>(`SELECT uid, report_path, results_path FROM runs WHERE uid LIKE 'job-%'`)
      ).rows.map((r) => [r.uid, r]),
    );
    assert.equal(paths['job-p-old'].report_path, null);
    assert.equal(paths['job-p-old'].results_path, null);
    assert.equal(paths['job-f-ancient'].report_path, null);
    assert.equal(paths['job-p-new'].report_path, 'job-p-new/html/index.html');
    assert.equal(paths['job-f-old'].report_path, 'job-f-old/html/index.html');
  });

  it('removes the oldest evidence first when over the size cap', async () => {
    const dir = ctx.cfg.artifactDir;
    for (const f of await fsp.readdir(dir))
      await fsp.rm(path.join(dir, f), { recursive: true, force: true });
    const cfg = { ...ctx.cfg, artifactMaxGb: 1 / 1024 }; // 1 MB
    const mk = async (uid: string, ageHours: number) => {
      const d = path.join(dir, uid);
      await fsp.mkdir(d);
      await fsp.writeFile(path.join(d, 'f'), Buffer.alloc(400 * 1024));
      const t = new Date(Date.now() - ageHours * 3600_000);
      await fsp.utimes(d, t, t);
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status) VALUES ($1,$1,now(),$2,'site','failed')`,
        [uid, checkId],
      );
    };
    await mk('c1', 5);
    await mk('c2', 4);
    await mk('c3', 3); // 1.2 MB > 1 MB
    await evidenceTick(ctx.db, cfg);
    const left = (await fsp.readdir(dir)).sort();
    assert.ok(!left.includes('c1'), 'oldest removed');
    assert.ok(left.includes('c3'), 'newest kept');
  });

  it('shows storage on the settings page to admins', async () => {
    const body = (
      await ctx.app.inject({ method: 'GET', url: '/settings?tab=storage', headers: ADMIN })
    ).body;
    assertHas(body, 'h2', 'Storage');
    assert.match(body, /Hourly rollups/);
  });
  it('does not count the "no agent is reporting" stand-in as a failed run in the rollup', async () => {
    await ctx.db.query(`DELETE FROM run_rollups_daily; DELETE FROM run_rollups; DELETE FROM runs`);
    await runCheck(ctx, 'site', { duration_ms: 100 });
    await runCheck(ctx, 'site', { duration_ms: 120 });
    await runCheck(ctx, 'site', { status: 'failed', error: 'No agent has reported for 9 minutes' });
    await ctx.db.query(
      `UPDATE runs SET ts = date_trunc('hour', now()) - interval '10 days' + interval '5 minutes'`,
    );
    await ctx.db.query(`UPDATE runs SET suite = 'agent-silent' WHERE status = 'failed'`);
    await rollupTick(ctx.db);
    const r = (
      await ctx.db.query(`SELECT runs, passed FROM run_rollups WHERE check_id = $1`, [checkId])
    ).rows;
    assert.deepEqual(
      r.map((x) => [x.runs, x.passed]),
      [[2, 2]],
      'an agent being silent is not the site failing',
    );
  });

  it('reads a true p95 of a day from run summaries, merges hours exactly, and backfills older rows', async () => {
    await ctx.db.query(`DELETE FROM run_rollups_daily; DELETE FROM run_rollups; DELETE FROM runs`);
    // 100 passed runs over two hours of one old day: durations 10..1000 ms in steps of 10, so the true p95 (rank 0.95*99) is 960 + 0.05*10
    const durs = Array.from({ length: 100 }, (_, i) => (i + 1) * 10);
    for (const d of durs) await runCheck(ctx, 'site', { duration_ms: d });
    await runCheck(ctx, 'site', { status: 'failed', error: 'x', duration_ms: 99999 }); // a failure never enters the summary
    await ctx.db.query(
      `UPDATE runs SET ts = date_trunc('day', now()) - interval '5 days' + interval '3 hours' + (duration_ms % 20) * interval '3 minutes' + (CASE WHEN duration_ms % 20 = 0 THEN interval '1 hour' ELSE interval '0' END)`,
    );
    await rollupTick(ctx.db);
    const rows = (
      await ctx.db.query(`SELECT hour, dur_sketch FROM run_rollups WHERE check_id = $1`, [checkId])
    ).rows;
    assert.equal(rows.length, 2, 'two hours');
    const total = rows.flatMap((r) => Object.values(r.dur_sketch as Record<string, number>));
    assert.equal(
      total.reduce((a, b) => a + Number(b), 0),
      100,
      'only passed runs are counted',
    );
    assert.equal(await rollupTick(ctx.db), 0, 'idempotent with summaries');
    await dailyRollupTick(ctx.db);
    const day = (await ctx.db.query(`SELECT dur_sketch FROM run_rollups_daily`)).rows[0]
      .dur_sketch as Record<string, number>;
    assert.equal(
      Object.values(day).reduce((a, b) => a + Number(b), 0),
      100,
      'the day is the hours added',
    );
    const truth = 960.5;
    const t = await trendSeries(ctx.db, checkId, 30);
    assert.equal(t.length, 1);
    assert.equal(t[0].p95_method, 'sketch');
    assert.ok(Math.abs((t[0].p95_ms as number) - truth) <= truth * 0.011 + 1, `p95 ${t[0].p95_ms}`);
    assert.ok((t[0].p95_ms as number) <= (t[0].max_ms as number), 'never above the slowest run');
    // the quantile helper agrees with the bucket function at the ends
    assert.equal(sketchQuantile({}, 0.5), null);
    const one = sketchQuantile({ [sketchBucket(250)]: 1 }, 0.95) as number;
    assert.ok(Math.abs(one - 250) <= 250 * 0.011);

    // an hourly row from before summaries existed: NULL keeps the upper bound, then the backfill fills it from the runs
    await ctx.db.query(
      `UPDATE run_rollups SET dur_sketch = NULL; UPDATE run_rollups_daily SET dur_sketch = NULL`,
    );
    const before = await trendSeries(ctx.db, checkId, 30);
    assert.equal(before[0].p95_method, 'upper_bound');
    assert.ok((await sketchBackfillTick(ctx.db)) > 0);
    assert.equal(await sketchBackfillTick(ctx.db), 0, 'nothing left to do');
    const after = await trendSeries(ctx.db, checkId, 30);
    assert.equal(after[0].p95_method, 'sketch');
    assert.equal(after[0].p95_ms, t[0].p95_ms);
    await ctx.db.query(`DELETE FROM run_rollups_daily; DELETE FROM run_rollups; DELETE FROM runs`);
  });
});
