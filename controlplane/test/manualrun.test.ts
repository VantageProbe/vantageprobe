import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, type TestCtx } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { assertHas } from './dom';

describe('Run now is an on-demand test', () => {
  let ctx: TestCtx;
  let checkId: string;
  let sent = 0;
  const fetchFn = (async () => {
    sent++;
    return { ok: true, status: 200 };
  }) as never;
  before(async () => {
    ctx = await makeApp({}, fetchFn);
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, consecutive, channel_id, org_id) SELECT 'down','consecutive_failures',1,id,$1 FROM alert_channels`,
      [org],
    );
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
  });
  after(async () => {
    await ctx.close();
  });

  const post = (path: string, json = true) =>
    ctx.app.inject({
      method: 'POST',
      url: path,
      headers: { ...ADMIN, ...(json ? { accept: 'application/json' } : {}) },
    });

  it('says what it queued, and watches it go from waiting to finished', async () => {
    const r = await post(`/checks/${checkId}/run-now`);
    const runs = r.json().runs as Array<{
      job_id: number;
      agent: string;
      state: string;
      online: boolean;
    }>;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].state, 'queued');
    assert.equal(runs[0].online, true);
    const status = async () =>
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${checkId}/run-status?jobs=${runs[0].job_id}`,
          headers: ADMIN,
        })
      ).json().runs[0];
    assert.equal((await status()).state, 'waiting');
    const job = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    assert.equal(job.job_id, runs[0].job_id);
    assert.equal((await status()).state, 'running');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'failed',
        error: 'boom',
        started_at: new Date().toISOString(),
        duration_ms: 321,
      },
    });
    const done = await status();
    assert.equal(done.state, 'failed');
    assert.equal(done.duration_ms, 321);
    assert.equal(done.error, 'boom');
    assert.equal(done.uid, `job-${job.job_id}`);
    // when it was asked for, taken and closed, and the limit it ran under, for the live page's timeline
    assert.ok(done.queued_at && done.started_at && done.finished_at);
    assert.ok(Date.parse(done.queued_at) <= Date.parse(done.started_at));
    assert.ok(Date.parse(done.started_at) <= Date.parse(done.finished_at));
    assert.equal(typeof done.timeout_s, 'number');
  });

  it('a failing on-demand run alerts nobody and is kept out of availability', async () => {
    assert.equal(sent, 0, 'no alert for a person testing');
    const run = (await ctx.db.query(`SELECT manual, maintenance FROM runs`)).rows[0];
    assert.equal(run.manual, true);
    assert.equal(run.maintenance, true);
    assert.equal((await ctx.db.query(`SELECT count(*)::int AS n FROM alert_state`)).rows[0].n, 0);
  });

  it('a second click while one is waiting says so instead of doing nothing', async () => {
    const a = (await post(`/checks/${checkId}/run-now`)).json().runs[0];
    const b = (await post(`/checks/${checkId}/run-now`)).json().runs;
    assert.equal(b.length, 1);
    assert.equal(b[0].job_id, a.job_id);
    assert.equal(b[0].state, 'already_queued');
  });

  const agentJob = async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    return r.statusCode === 200 ? r.json() : ({} as Record<string, unknown>);
  };
  const progress = async (jobs: number[]) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${jobs.join(',')}`,
        headers: ADMIN,
      })
    ).json().runs as Array<{
      job_id: number;
      state: string;
      scheduled_running: boolean;
      uid: string | null;
    }>;
  const cancel = (jobs: number[], headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url: `/checks/${checkId}/live/cancel`,
      headers: {
        ...headers,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      payload: `jobs=${jobs.join(',')}`,
    });
  const clear = () =>
    ctx.db.query(`UPDATE jobs SET status = 'done' WHERE status IN ('pending', 'leased')`);

  it('is its own run beside a scheduled one that is waiting: the scheduled run stays scheduled, and the test goes first', async () => {
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    const scheduled = (await ctx.db.query(`SELECT id FROM jobs WHERE status = 'pending'`)).rows[0]
      .id;
    const r = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
      state: string;
    }>;
    assert.equal(r.length, 1);
    assert.equal(r[0].state, 'queued', 'a new test, not the scheduled run');
    assert.notEqual(r[0].job_id, Number(scheduled));
    const kept = (await ctx.db.query('SELECT manual, status FROM jobs WHERE id = $1', [scheduled]))
      .rows[0];
    assert.deepEqual(
      kept,
      { manual: false, status: 'pending' },
      'the scheduled run is exactly as it was',
    );
    assert.equal((await agentJob()).job_id, r[0].job_id, 'the person waiting is served first');
    assert.equal(
      (await agentJob()).job_id,
      Number(scheduled),
      'and the scheduled run still runs after it',
    );
    await clear();
  });

  it('starts beside a scheduled run that is already running, and says so', async () => {
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    const running = await agentJob();
    assert.equal(running.manual, undefined, 'a scheduled run is not a test');
    const r = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
      state: string;
    }>;
    assert.equal(r[0].state, 'queued', 'not pointed at the scheduled run that is running');
    assert.equal((await progress([r[0].job_id]))[0].scheduled_running, true);
    const test = await agentJob();
    assert.equal(test.job_id, r[0].job_id);
    assert.equal(test.manual, true, 'the agent is told it is a test, which can be cancelled');
    // finishing the test leaves the scheduled run's place alone: it can still be answered, and it counts
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: running.job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 5,
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(
      (await ctx.db.query('SELECT manual FROM runs WHERE uid = $1', [`job-${running.job_id}`]))
        .rows[0].manual,
      false,
    );
    await clear();
  });

  it('cancels a test that is waiting, and a second click finds nothing to cancel', async () => {
    await clear();
    const [run] = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
    }>;
    assert.deepEqual((await cancel([run.job_id])).json().cancelled, [run.job_id]);
    assert.equal((await progress([run.job_id]))[0].state, 'cancelled');
    assert.deepEqual((await cancel([run.job_id])).json().cancelled, []);
    assert.equal((await agentJob()).job_id, undefined, 'nothing is left for the agent to start');
    // the pair is free again: the next test starts fresh
    const again = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
      state: string;
    }>;
    assert.equal(again[0].state, 'queued');
    await clear();
  });

  it('cancels a test that is running: the agent is told, its late result is refused, and no run is kept', async () => {
    await clear();
    const [run] = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
    }>;
    const job = await agentJob();
    assert.equal(job.job_id, run.job_id);
    const asks = async () =>
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/v1/agent/jobs/${run.job_id}/cancelled`,
          headers: AGENT_AUTH,
        })
      ).json().cancelled;
    assert.equal(await asks(), false);
    assert.deepEqual((await cancel([run.job_id])).json().cancelled, [run.job_id]);
    assert.equal(await asks(), true);
    assert.equal((await progress([run.job_id]))[0].state, 'cancelled');
    const late = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: run.job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 5,
      },
    });
    assert.equal(late.statusCode, 409, 'a result for a cancelled test is not kept');
    assert.equal(
      (await ctx.db.query('SELECT 1 FROM runs WHERE uid = $1', [`job-${run.job_id}`])).rowCount,
      0,
    );
    await clear();
  });

  it("cannot cancel a scheduled run, another team's test, or a finished one, and a viewer may not cancel at all", async () => {
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    const scheduled = Number(
      (await ctx.db.query(`SELECT id FROM jobs WHERE status = 'pending'`)).rows[0].id,
    );
    assert.deepEqual(
      (await cancel([scheduled])).json().cancelled,
      [],
      "a scheduled run is not a person's test",
    );
    assert.equal(
      (await ctx.db.query('SELECT status FROM jobs WHERE id = $1', [scheduled])).rows[0].status,
      'pending',
    );
    await clear();
    const [run] = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
    }>;
    const viewer = await cancel([run.job_id], {
      authorization: 'Basic ' + Buffer.from('viewer:viewerpass1').toString('base64'),
    });
    assert.ok([401, 403].includes(viewer.statusCode), `a viewer: ${viewer.statusCode}`);
    assert.equal((await progress([run.job_id]))[0].state, 'waiting', 'still there');
    await clear();
  });

  it('says a finished test is still saving its video and screenshots until they are in, then calls it finished', async () => {
    await clear();
    const [run] = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
    }>;
    const job = await agentJob();
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'failed',
        error: 'x',
        has_artifacts: true,
        started_at: new Date().toISOString(),
        duration_ms: 5,
      },
    });
    assert.equal(
      (await progress([run.job_id]))[0].state,
      'finishing',
      'the result is in, the evidence is not',
    );
    await ctx.db.query(`UPDATE runs SET results_path = uid WHERE uid = $1`, [`job-${run.job_id}`]);
    const done = (await progress([run.job_id]))[0];
    assert.equal(done.state, 'failed');
    assert.equal(done.uid, `job-${run.job_id}`);
  });

  it('takes you to a live page for the runs, which reports on them and ends by opening a single result', async () => {
    const r = await post(`/checks/${checkId}/run-now`, false);
    assert.equal(r.statusCode, 302);
    const loc = String(r.headers.location);
    assert.match(loc, /\/checks\/[0-9a-f-]+\/live\?jobs=\d+/);
    const page = (await ctx.app.inject({ method: 'GET', url: loc, headers: ADMIN })).body;
    assert.match(page, /Testing Shop/);
    assertHas(page, '#live[data-jobs]');
    assert.match(page, /does not count toward alerts or availability/);
    const jobs = /jobs=(\d+)/.exec(loc)![1];
    const data = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${jobs}`,
        headers: ADMIN,
      })
    ).json();
    assert.equal(data.runs.length, 1);
    assert.equal(data.runs[0].state, 'waiting');
    assert.deepEqual(data.live, {});
    const none = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}/live`, headers: ADMIN })
    ).body;
    assert.match(none, /Nothing was started/);
  });

  it('a later failing scheduled run still counts, and the earlier test does not feed the alert', async () => {
    await ctx.db.query(`UPDATE jobs SET status='done' WHERE status IN ('pending','leased')`);
    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '1 hour'`);
    await scheduleTick(ctx.db);
    const job = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'failed',
        error: 'down',
        started_at: new Date().toISOString(),
        duration_ms: 10,
      },
    });
    assert.equal(sent, 1);
  });

  it('says when the next scheduled run is due, and which scheduled run is going now', async () => {
    const sched = async () =>
      (
        await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}/schedule`, headers: ADMIN })
      ).json();
    await ctx.db.query(`UPDATE jobs SET status='done' WHERE status IN ('pending','leased')`);
    await ctx.db.query(`UPDATE checks SET interval_seconds = 300 WHERE id = $1`, [checkId]);
    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '100 seconds'`);
    let s = await sched();
    assert.equal(s.enabled, true);
    assert.equal(s.interval_s, 300);
    assert.deepEqual(s.open, []);
    const left = (Date.parse(s.next_due) - Date.parse(s.now)) / 1000;
    assert.ok(left > 190 && left <= 200, `due in about 200 s, not ${left}`);
    // due now: the scheduler makes the job, the agent takes it, and the chip says it is running there
    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '1 hour'`);
    await scheduleTick(ctx.db);
    s = await sched();
    assert.equal(s.open[0]?.state, 'waiting');
    await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    s = await sched();
    assert.equal(s.open[0]?.state, 'running');
    assert.equal(typeof s.open[0]?.agent, 'string');
    // the page carries the chip, and a paused check has no next run
    assertHas(
      (await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })).body,
      `[data-nextrun="${checkId}"]`,
    );
    await ctx.db.query(`UPDATE checks SET enabled = false WHERE id = $1`, [checkId]);
    s = await sched();
    assert.equal(s.enabled, false);
    assert.equal(s.next_due, null);
    await ctx.db.query(`UPDATE checks SET enabled = true WHERE id = $1`, [checkId]);
    // with every agent that runs it offline, the chip says it waits for one instead of "starting"
    assert.equal((await sched()).offline, false);
    await ctx.db.query(`UPDATE agents SET last_seen = now() - interval '1 hour'`);
    assert.equal((await sched()).offline, true);
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/00000000-0000-0000-0000-000000000000/schedule`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
  });
  it('lets a stopping agent give back the job it holds, and only that one', async () => {
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    const job = await agentJob();
    const release = (id: unknown) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/v1/agent/jobs/${id}/release`,
        headers: AGENT_AUTH,
      });
    const state = async () =>
      (await ctx.db.query('SELECT status FROM jobs WHERE id = $1', [job.job_id])).rows[0].status;
    assert.equal(await state(), 'leased');
    assert.equal((await release(job.job_id)).json().released, true);
    assert.equal(await state(), 'expired', 'the pair is free for the next schedule tick');
    assert.equal(
      (await release(job.job_id)).json().released,
      false,
      'a second call changes nothing',
    );
    assert.equal((await release('nope')).statusCode, 400);
    await clear();
  });
  it('hands an agent that only has room for browser tests nothing else, except tests a person is waiting for', async () => {
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    const next = (q: string) =>
      ctx.app.inject({
        method: 'GET',
        url: `/api/v1/agent/jobs/next?wait=0${q}`,
        headers: AGENT_AUTH,
      });
    assert.equal((await next('&only=browser')).statusCode, 204, 'an http job stays queued');
    await clear();
    const [run] = (await post(`/checks/${checkId}/run-now`)).json().runs as Array<{
      job_id: number;
    }>;
    const got = await next('&only=browser');
    assert.equal(got.statusCode, 200, 'a test a person started is still handed over');
    assert.equal(got.json().job_id, run.job_id);
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    assert.equal((await next('')).statusCode, 200, 'without the flag it is handed over as before');
    await clear();
  });
  it('frees what a previous run of the agent left leased when the agent starts again', async () => {
    await clear();
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a`,
    );
    const job = await agentJob();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/jobs/release-all',
      headers: AGENT_AUTH,
    });
    assert.equal(r.json().released, 1);
    assert.equal(
      (await ctx.db.query('SELECT status FROM jobs WHERE id = $1', [job.job_id])).rows[0].status,
      'expired',
    );
    await clear();
  });
});

describe('an agent that hung up while waiting for work', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp({}, (async () => ({ ok: true, status: 200 })) as never);
    await addCheckVia(ctx, { name: 'Gone', slug: 'gone', target: 'https://gone.example.com' });
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
  });
  after(async () => {
    await ctx.close();
  });

  it('is not handed a job that is queued after it left', async () => {
    const http = await import('node:http');
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (ctx.app.server.address() as { port: number }).port;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/v1/agent/jobs/next?wait=20',
      headers: AGENT_AUTH,
    });
    req.on('error', () => {});
    req.end();
    await new Promise((r) => setTimeout(r, 400)); // the request is now waiting for work
    req.destroy(); // the agent's connection drops (a proxy's idle timeout, a restart)
    await new Promise((r) => setTimeout(r, 300));
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, manual) SELECT c.id, a.id, false FROM checks c, agents a WHERE NOT a.system`,
    );
    await new Promise((r) => setTimeout(r, 1500)); // long enough for the waiting request to look again
    const leased = (
      await ctx.db.query(`SELECT count(*)::int AS n FROM jobs WHERE status = 'leased'`)
    ).rows[0].n;
    assert.equal(leased, 0);
  });
});
