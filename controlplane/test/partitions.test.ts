import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import {
  _resetSkippedPartitionDrops,
  dropOldPartitions,
  dropOldRunPartitions,
  ensurePartitions,
  ensureRunPartitions,
  listPartitions,
  listRunPartitions,
  skippedPartitionDrops,
} from '../src/partitions';
import { retentionTick } from '../src/scheduler';
import { trimOldRunRows } from '../src/partitions';

describe('runs partitioned by month', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  const insert = (uid: string, ts: string) =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status) VALUES ($1,$1,$2,$3,$4,'site','passed')`,
      [uid, ts, checkId, orgId],
    );
  const month = (offset: number) => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 15, 12));
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    checkId = (await ctx.db.query(`SELECT id FROM checks`)).rows[0].id;
    orgId = (await ctx.db.query(`SELECT org_id FROM checks`)).rows[0].org_id;
  });
  after(async () => {
    await ctx.close();
  });

  it('has a partition for last, this and the next two months, plus a default, each with row-level security', async () => {
    const parts = await listRunPartitions(ctx.db);
    const names = parts.filter((p) => !p.isDefault).map((p) => p.name);
    for (const o of [-1, 0, 1, 2]) {
      const d = month(o);
      assert.ok(
        names.includes(
          `runs_p${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`,
        ),
        `month ${o}`,
      );
    }
    assert.ok(parts.some((p) => p.isDefault));
    const off = (
      await ctx.db.query(
        `SELECT relname FROM pg_class WHERE relname LIKE 'runs\\_p%' AND relkind = 'r' AND NOT relrowsecurity`,
      )
    ).rows;
    assert.deepEqual(off, [], 'every partition has row-level security');
    await ensureRunPartitions(ctx.db);
    await ensureRunPartitions(ctx.db); // idempotent
    assert.equal((await listRunPartitions(ctx.db)).length, parts.length);
  });

  it('routes rows to the right month, and out-of-range rows to the default partition instead of failing', async () => {
    await insert('job-p1', month(0).toISOString());
    await insert('job-p2', month(-1).toISOString());
    await insert('job-p3', '2019-03-01T00:00:00Z');
    const where = async (uid: string) =>
      (await ctx.db.query(`SELECT tableoid::regclass::text AS t FROM runs WHERE uid = $1`, [uid]))
        .rows[0].t;
    const d = month(0);
    assert.equal(
      await where('job-p1'),
      `runs_p${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`,
    );
    assert.equal(await where('job-p3'), 'runs_default');
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM runs WHERE uid LIKE 'job-p%'`)).rows[0].n,
      3,
      'one table to the queries',
    );
  });

  it('prunes partitions for a time-range query', async () => {
    const plan = (
      await ctx.db.query(
        `EXPLAIN SELECT * FROM runs WHERE ts >= $1::timestamptz AND ts < $2::timestamptz`,
        [month(0).toISOString().slice(0, 8) + '01', month(0).toISOString().slice(0, 8) + '28'],
      )
    ).rows
      .map((r) => r['QUERY PLAN'])
      .join('\n');
    const scanned = (plan.match(/runs_p\d{6}/g) ?? []).filter((v, i, a) => a.indexOf(v) === i);
    assert.equal(scanned.length, 1, plan);
  });

  it('deleting a run removes its detail rows, also under a team’s row-level security', async () => {
    await insert('job-c1', month(0).toISOString());
    await ctx.db.query(
      `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ('job-c1','TOTAL',5, (SELECT org_id FROM runs WHERE uid = 'job-c1'), (SELECT ts FROM runs WHERE uid = 'job-c1'))`,
    );
    await ctx.db.query(
      `INSERT INTO hops (run_uid, hop, ip, org_id, ts) VALUES ('job-c1',1,'10.0.0.1', (SELECT org_id FROM runs WHERE uid = 'job-c1'), (SELECT ts FROM runs WHERE uid = 'job-c1'))`,
    );
    await ctx.db.query(`DELETE FROM runs WHERE uid = 'job-c1'`);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM run_steps WHERE run_uid = 'job-c1'`))
        .rows[0].n,
      0,
    );
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM hops WHERE run_uid = 'job-c1'`)).rows[0]
        .n,
      0,
    );
  });

  it('retention drops whole old months with their detail rows and keeps the rest', async () => {
    const old = month(-8),
      keep = month(-1);
    await ctx.db.query(`SELECT runs_ensure_partition($1::date)`, [old.toISOString().slice(0, 10)]);
    await insert('job-old1', old.toISOString());
    await insert('job-old2', new Date(old.getTime() + 86400_000).toISOString());
    await ctx.db.query(
      `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ('job-old1','TOTAL',5, (SELECT org_id FROM runs WHERE uid = 'job-old1'), (SELECT ts FROM runs WHERE uid = 'job-old1'))`,
    );
    await ctx.db.query(
      `INSERT INTO run_requests (run_uid, seq, url, org_id, ts) VALUES ('job-old1',0,'https://x.test', (SELECT org_id FROM runs WHERE uid = 'job-old1'), (SELECT ts FROM runs WHERE uid = 'job-old1'))`,
    );
    const name = `runs_p${old.getUTCFullYear()}${String(old.getUTCMonth() + 1).padStart(2, '0')}`;
    assert.ok((await listRunPartitions(ctx.db)).some((p) => p.name === name));
    const dropped = await dropOldRunPartitions(ctx.db, new Date(Date.now() - 90 * 86400_000));
    assert.equal(dropped, 2);
    assert.ok(!(await listRunPartitions(ctx.db)).some((p) => p.name === name), 'the month is gone');
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM run_steps WHERE run_uid LIKE 'job-old%'`))
        .rows[0].n,
      0,
    );
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM run_requests WHERE run_uid LIKE 'job-old%'`,
        )
      ).rows[0].n,
      0,
    );
    assert.ok(
      (await ctx.db.query(`SELECT 1 FROM runs WHERE uid = 'job-p2'`)).rowCount,
      'recent rows are untouched',
    );
    void keep;
  });

  it('retentionTick also clears old rows that live in the default partition, and reports the total', async () => {
    const before = (await ctx.db.query(`SELECT count(*)::int AS n FROM runs`)).rows[0].n;
    const out = await retentionTick(ctx.db, ctx.cfg); // job-p3 is from 2019, in the default partition
    assert.equal(out.runs, 1);
    assert.equal((await ctx.db.query(`SELECT count(*)::int AS n FROM runs`)).rows[0].n, before - 1);
  });

  it('counts a partition drop skipped when a lock cannot be had in time', async () => {
    const old = month(-9);
    await ctx.db.query(`SELECT runs_ensure_partition($1::date)`, [old.toISOString().slice(0, 10)]);
    const name = `runs_p${old.getUTCFullYear()}${String(old.getUTCMonth() + 1).padStart(2, '0')}`;
    assert.ok((await listRunPartitions(ctx.db)).some((p) => p.name === name));
    _resetSkippedPartitionDrops();
    const holder = await ctx.db.connect();
    try {
      await holder.query('BEGIN');
      // SHARE blocks DROP (needs ACCESS EXCLUSIVE) but still lets catalog reads and COUNT finish,
      // so listPartitions does not hang the way ACCESS EXCLUSIVE would.
      await holder.query(`LOCK TABLE ${name} IN SHARE MODE`);
      const before = skippedPartitionDrops();
      await dropOldPartitions(ctx.db, 'runs', new Date(Date.now() - 90 * 86400_000), true);
      assert.ok(skippedPartitionDrops() > before, 'skipped drop is counted');
      assert.ok(
        (await listRunPartitions(ctx.db)).some((p) => p.name === name),
        'the locked month is still there',
      );
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('partitions the run detail tables by month and the real-user and device tables by day, each partition locked down and tuned', async () => {
    await ensurePartitions(ctx.db);
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    for (const t of ['run_steps', 'page_perf', 'hops', 'run_requests', 'visual_results'])
      assert.ok(
        (await listPartitions(ctx.db, t)).some((p) => p.name === `${t}_p${day.slice(0, 6)}`),
        t,
      );
    for (const t of [
      'rum_views',
      'rum_errors',
      'endpoint_samples',
      'endpoint_app_minutes',
      'endpoint_results',
    ])
      assert.ok(
        (await listPartitions(ctx.db, t)).some((p) => p.name === `${t}_p${day}`),
        t,
      );
    const loose = (
      await ctx.db.query(
        `SELECT c.relname, c.relrowsecurity, c.reloptions FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent::regclass::text IN (SELECT parent FROM partition_plan) AND (NOT c.relrowsecurity OR c.reloptions IS NULL)`,
      )
    ).rows;
    assert.deepEqual(
      loose,
      [],
      'every partition has row-level security and its autovacuum settings',
    );
  });

  it('a detail row carries its run’s team and time, and leaves with the run', async () => {
    await insert('job-d1', month(0).toISOString());
    await ctx.db.query(
      `INSERT INTO page_perf (run_uid, page, load_ms, org_id, ts) SELECT uid, 'home', 5, org_id, ts FROM runs WHERE uid = 'job-d1'`,
    );
    await ctx.db.query(
      `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) SELECT uid, 'a', 5, org_id, ts FROM runs WHERE uid = 'job-d1'`,
    );
    await assert.rejects(
      ctx.db.query(`INSERT INTO run_steps (run_uid, step, ms) VALUES ('job-d1', 'b', 5)`),
      /null value in column "(org_id|ts)"/,
      'a writer that forgets them is told so',
    );
    // its time changes into another month: the details go with it
    await ctx.db.query(`UPDATE runs SET ts = ts - interval '40 days' WHERE uid = 'job-d1'`);
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM run_steps s JOIN runs r ON r.uid = s.run_uid AND r.ts = s.ts WHERE r.uid = 'job-d1'`,
        )
      ).rows[0].n,
      1,
    );
    await ctx.db.query(`DELETE FROM runs WHERE uid = 'job-d1'`);
    for (const t of ['page_perf', 'run_steps'])
      assert.equal(
        (await ctx.db.query(`SELECT count(*)::int AS n FROM ${t} WHERE run_uid = 'job-d1'`)).rows[0]
          .n,
        0,
        t,
      );
  });

  it('retention drops whole days of real-user rows, and clears old rows that landed in the default partition', async () => {
    const site = (
      await ctx.db.query(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Shop', 'key-part-0123456789', ARRAY['shop.example.com']) RETURNING id`,
        [orgId],
      )
    ).rows[0].id;
    const old = new Date(Date.now() - 40 * 86400_000);
    await ctx.db.query(`SELECT vantageprobe_ensure_partition('rum_views', $1::date)`, [
      old.toISOString().slice(0, 10),
    ]);
    const view = (ts: Date | string, page: string) =>
      ctx.db.query(
        `INSERT INTO rum_views (site_id, org_id, ts, page, device) VALUES ($1, $2, $3, $4, 'desktop')`,
        [site, orgId, ts, page],
      );
    await view(old, '/old');
    await view('2019-01-01T00:00:00Z', '/ancient'); // no partition for that day: the default one
    await view(new Date(), '/now');
    const name = `rum_views_p${old.toISOString().slice(0, 10).replace(/-/g, '')}`;
    assert.ok((await listPartitions(ctx.db, 'rum_views')).some((p) => p.name === name));
    await dropOldPartitions(ctx.db, 'rum_views', new Date(Date.now() - 30 * 86400_000));
    assert.ok(
      !(await listPartitions(ctx.db, 'rum_views')).some((p) => p.name === name),
      'the day is gone',
    );
    await retentionTick(ctx.db, ctx.cfg);
    assert.deepEqual(
      (await ctx.db.query(`SELECT page FROM rum_views ORDER BY page`)).rows.map((r) => r.page),
      ['/now'],
    );
  });
  it('trims the cutoff month in slices, runs and detail rows together, and keeps what is newer', async () => {
    const d = month(0);
    const early = [1, 2, 3].map(
      (n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), n, 1)),
    );
    const late = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 27, 1));
    const cutoff = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 10));
    for (const [i, ts] of [...early, late].entries()) {
      await insert(`job-trim${i}`, ts.toISOString());
      await ctx.db.query(
        `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,'TOTAL',5,$2,$3)`,
        [`job-trim${i}`, orgId, ts.toISOString()],
      );
    }
    const older = (
      await ctx.db.query(`SELECT count(*)::int AS n FROM runs WHERE ts < $1`, [cutoff])
    ).rows[0].n; // includes rows other tests left in the default partition
    const gone = await trimOldRunRows(ctx.db, cutoff, 2); // slices of two, so the loop has to go round
    assert.equal(gone, older);
    assert.ok(gone >= 3);
    const left = (
      await ctx.db.query(`SELECT run_uid FROM run_steps WHERE run_uid LIKE 'job-trim%'`)
    ).rows.map((r) => r.run_uid);
    assert.deepEqual(left, ['job-trim3'], 'old detail rows went with their runs');
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM runs WHERE uid LIKE 'job-trim%'`)).rows[0]
        .n,
      1,
    );
  });
});
