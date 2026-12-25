/**
 * Late results after lease expiry.
 *
 * Alerts (`ORDER BY ts DESC`) and `run_latest` (update only when `ts` is not older)
 * both key off the run's start time (`runs.ts` from correctStart), not arrival time.
 * A late post for an expired job is still accepted and stored (complete allows
 * `expired` so a slow agent is not lost), but with an older start it slots behind
 * the successor run: latest status and consecutive alerts stay on the fresher run.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp } from './helpers';
import { expireTick, scheduleTick } from '../src/scheduler';

type Ctx = Awaited<ReturnType<typeof makeApp>>;
const auth = { authorization: 'Bearer syn_testtoken_local' };

async function lease(ctx: Ctx, slug: string) {
  for (let i = 0; i < 20; i++) {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: auth,
    });
    if (r.statusCode === 204) return null;
    assert.equal(r.statusCode, 200);
    if (r.json().check.slug === slug) return r.json() as { job_id: number };
  }
  return null;
}

async function postResult(ctx: Ctx, jobId: number, status: 'passed' | 'failed', startedAt: string) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent/results',
    headers: auth,
    payload: {
      job_id: jobId,
      status,
      started_at: startedAt,
      duration_ms: 100,
    },
  });
}

describe('late result after lease expiry', () => {
  let ctx: Ctx;

  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Fence',
        slug: 'fence',
        type: 'http',
        target: 'https://example.com',
        interval_seconds: '30',
        timeout_seconds: '20',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    assert.equal(r.statusCode, 302, r.body);

    // One consecutive failure would fire if latest flipped to the late failed run.
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/alerts/channels',
          headers: { ...ADMIN, ...form },
          payload: enc({
            name: 'Fence webhook',
            kind: 'webhook',
            url: 'https://example.com/hook',
          }),
        })
      ).statusCode,
      302,
    );
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/alerts/rules',
          headers: { ...ADMIN, ...form },
          payload: enc({
            name: 'Fence down',
            kind: 'consecutive_failures',
            threshold: '0',
            consecutive: '1',
            channel_id: ch,
            check_id: '',
          }),
        })
      ).statusCode,
      302,
    );
  });

  after(() => ctx.close());

  it('saves a late older run without moving latest status or firing alerts', async () => {
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '1 hour'
       WHERE status IN ('pending','leased','done','expired')`,
    );

    await scheduleTick(ctx.db);
    const stale = await lease(ctx, 'fence');
    assert.ok(stale, 'expected a first lease');
    // Put the stalled lease two minutes in the past so its start stays older than the
    // successor after correctStart clamps to [leased_at, now − duration].
    await ctx.db.query(
      `UPDATE jobs SET leased_at = now() - interval '2 minutes',
                          lease_expires = now() - interval '1 second' WHERE id = $1`,
      [stale.job_id],
    );
    const leasedAt = (
      await ctx.db.query<{ leased_at: Date }>('SELECT leased_at FROM jobs WHERE id = $1', [
        stale.job_id,
      ])
    ).rows[0].leased_at;
    await expireTick(ctx.db);
    assert.equal(
      (
        await ctx.db.query<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [
          stale.job_id,
        ])
      ).rows[0].status,
      'expired',
    );

    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE id = $1`, [
      stale.job_id,
    ]);
    await scheduleTick(ctx.db);
    const fresh = await lease(ctx, 'fence');
    assert.ok(fresh, 'expected a successor lease after expire');
    assert.notEqual(fresh.job_id, stale.job_id);

    const leaseMs = new Date(leasedAt).getTime();
    const freshStarted = new Date().toISOString();
    const freshPost = await postResult(ctx, fresh.job_id, 'passed', freshStarted);
    assert.equal(freshPost.statusCode, 200, freshPost.body);

    const latestAfterFresh = (
      await ctx.db.query<{ uid: string; status: string }>(
        `SELECT uid, status FROM run_latest WHERE check_id = (SELECT id FROM checks WHERE slug = 'fence')`,
      )
    ).rows[0];
    assert.equal(latestAfterFresh.uid, `job-${fresh.job_id}`);
    assert.equal(latestAfterFresh.status, 'passed');

    // Late post uses the stalled run's real start (just after its lease), older than the fresh run.
    const lateStarted = new Date(leaseMs + 100).toISOString();
    const latePost = await postResult(ctx, stale.job_id, 'failed', lateStarted);
    assert.equal(latePost.statusCode, 200, latePost.body);

    const runs = (
      await ctx.db.query<{ uid: string; status: string; ts: Date }>(
        `SELECT uid, status, ts FROM runs WHERE test_id = 'fence' ORDER BY ts`,
      )
    ).rows;
    assert.equal(runs.length, 2, `expected two runs, got ${JSON.stringify(runs)}`);
    assert.ok(runs.some((r) => r.uid === `job-${stale.job_id}` && r.status === 'failed'));
    assert.ok(runs.some((r) => r.uid === `job-${fresh.job_id}` && r.status === 'passed'));
    assert.ok(
      new Date(runs.find((r) => r.uid === `job-${stale.job_id}`)!.ts).getTime() <
        new Date(runs.find((r) => r.uid === `job-${fresh.job_id}`)!.ts).getTime(),
      'late run must keep the older start time',
    );

    const latest = (
      await ctx.db.query<{ uid: string; status: string }>(
        `SELECT uid, status FROM run_latest WHERE check_id = (SELECT id FROM checks WHERE slug = 'fence')`,
      )
    ).rows[0];
    assert.equal(latest.uid, `job-${fresh.job_id}`, 'run_latest must stay on the fresher run');
    assert.equal(latest.status, 'passed');

    const firing = (
      await ctx.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM alert_state WHERE state = 'firing'
         AND check_id = (SELECT id FROM checks WHERE slug = 'fence')`,
      )
    ).rows[0].n;
    assert.equal(firing, 0, 'a late older failure must not fire consecutive alerts');

    // The agent sends it again when the answer got lost on the way
    const again = await postResult(ctx, stale.job_id, 'failed', lateStarted);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(
      (
        await ctx.db.query<{ uid: string }>(
          `SELECT uid FROM runs WHERE test_id = 'fence' ORDER BY ts`,
        )
      ).rows.map((r) => r.uid),
      [`job-${stale.job_id}`, `job-${fresh.job_id}`],
    );
  });
});
