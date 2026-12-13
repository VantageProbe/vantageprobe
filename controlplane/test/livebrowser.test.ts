import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, type TestCtx } from './helpers';

// a 1x1 JPEG
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

describe('live view of a browser run', () => {
  let ctx: TestCtx;
  let checkId: string;
  let job: number;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'checkout.spec.ts',
    });
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });
  const live = (id: number, body: object) =>
    ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/jobs/${id}/live`,
      headers: AGENT_AUTH,
      payload: body,
    });

  it('tells the agent to stream an on-demand browser run, and only that', async () => {
    const r = (
      await ctx.app.inject({
        method: 'POST',
        url: `/checks/${checkId}/run-now`,
        headers: { ...ADMIN, accept: 'application/json' },
      })
    ).json().runs as Array<{ job_id: number }>;
    job = r[0].job_id;
    const leased = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    assert.equal(leased.job_id, job);
    assert.equal(leased.live, true);
  });

  it('keeps the steps and the latest picture, shows them to the team, and drops them when the result arrives', async () => {
    assert.equal(
      (
        await live(job, {
          steps: [
            { step: 'open home', state: 'done', ms: 420 },
            { step: 'add to cart', state: 'running', ms: 0 },
          ],
          frame: JPEG.toString('base64'),
        })
      ).statusCode,
      204,
    );
    const data = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${job}`,
        headers: ADMIN,
      })
    ).json();
    assert.equal(data.runs[0].state, 'running');
    assert.deepEqual(
      data.live[job].steps.map((s: { step: string; state: string }) => `${s.step}:${s.state}`),
      ['open home:done', 'add to cart:running'],
    );
    assert.ok(data.live[job].frame > 0);
    const img = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/live-frame?job=${job}`,
      headers: ADMIN,
    });
    assert.equal(img.statusCode, 200);
    assert.equal(img.headers['content-type'], 'image/jpeg');
    assert.ok(img.rawPayload.equals(JPEG));
    assert.equal(img.headers['cache-control'], 'no-store');
    // steps alone keep the picture; a later picture replaces it
    assert.equal(
      (await live(job, { steps: [{ step: 'open home', state: 'done', ms: 420 }] })).statusCode,
      204,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${checkId}/live-frame?job=${job}`,
          headers: ADMIN,
        })
      ).statusCode,
      200,
    );
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 900,
      },
    });
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM job_live')).rows[0].n, 0);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${checkId}/live-frame?job=${job}`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
  });

  it("refuses what it should: not a JPEG, someone else's job, a job that is not an on-demand run, a missing job", async () => {
    const r = (
      await ctx.app.inject({
        method: 'POST',
        url: `/checks/${checkId}/run-now`,
        headers: { ...ADMIN, accept: 'application/json' },
      })
    ).json().runs as Array<{ job_id: number }>;
    const j2 = r[0].job_id;
    await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.equal(
      (await live(j2, { frame: Buffer.from('not an image at all').toString('base64') })).statusCode,
      204,
      'nothing usable: nothing stored',
    );
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM job_live')).rows[0].n, 0);
    assert.equal(
      (await live(99999, { steps: [{ step: 'x', state: 'done', ms: 1 }] })).statusCode,
      404,
    );
    await ctx.db.query(`UPDATE jobs SET manual = false WHERE id = $1`, [j2]);
    assert.equal(
      (await live(j2, { steps: [{ step: 'x', state: 'done', ms: 1 }] })).statusCode,
      404,
      'scheduled runs are not streamed',
    );
    assert.equal(
      (await ctx.app.inject({ method: 'POST', url: `/api/v1/agent/jobs/${j2}/live`, payload: {} }))
        .statusCode,
      401,
    );
  });
});

describe('live view of an API run', () => {
  let ctx: TestCtx;
  let checkId: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Orders API',
      slug: 'orders-api',
      type: 'api',
      target: 'https://api.example.com',
      cfg_steps: JSON.stringify([
        { name: 'sign in', method: 'POST', url: 'https://api.example.com/login' },
        { name: 'orders', url: 'https://api.example.com/orders' },
        { name: 'detail', url: 'https://api.example.com/orders/1' },
      ]),
    });
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });
  const runNow = async () => {
    const job = (
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/checks/${checkId}/run-now`,
          headers: { ...ADMIN, accept: 'application/json' },
        })
      ).json().runs as Array<{ job_id: number }>
    )[0].job_id;
    const leased = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    assert.equal(leased.job_id, job);
    return { job, leased };
  };
  const liveData = async (job: number) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${job}`,
        headers: ADMIN,
      })
    ).json();

  it('streams an on-demand API run: step N of M, and the failed step with why', async () => {
    const { job, leased } = await runNow();
    assert.equal(leased.live, true, 'API checks stream their steps too');
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/jobs/${job}/live`,
      headers: AGENT_AUTH,
      payload: {
        steps: [
          { step: 'Getting ready', state: 'done', ms: 0, prep: true },
          { step: 'sign in', state: 'done', ms: 120, of: 3 },
          { step: 'orders', state: 'failed', ms: 80, of: 3, error: 'unexpected HTTP status 503' },
          { step: 'odd', state: 'exploded', ms: -5, of: 99999, error: 'not failed, not kept' },
        ],
      },
    });
    assert.equal(r.statusCode, 204);
    const steps = (await liveData(job)).live[job].steps;
    assert.deepEqual(steps[0], { step: 'Getting ready', state: 'done', ms: 0, prep: true });
    assert.deepEqual(steps[1], { step: 'sign in', state: 'done', ms: 120, of: 3 });
    assert.deepEqual(steps[2], {
      step: 'orders',
      state: 'failed',
      ms: 80,
      of: 3,
      error: 'unexpected HTTP status 503',
    });
    assert.deepEqual(steps[3], { step: 'odd', state: 'done', ms: 0 }, 'unknown state, bad numbers');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job,
        status: 'failed',
        error: 'step "orders": unexpected HTTP status 503',
        started_at: new Date().toISOString(),
        duration_ms: 200,
        steps: { 'sign in': 120, orders: 80 },
      },
    });
  });

  it('knows how many steps the check usually has from its last passed run', async () => {
    const { job } = await runNow();
    assert.equal((await liveData(job)).expect, null, 'no passed run yet');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 300,
        steps: { 'sign in': 100, orders: 120, detail: 80 },
      },
    });
    assert.equal((await liveData(job)).expect, 3);
  });
});
