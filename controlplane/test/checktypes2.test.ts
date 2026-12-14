import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, addCheckVia, runCheck, type TestCtx } from './helpers';
import { assertHas } from './dom';

const STEPS = JSON.stringify([
  {
    name: 'login',
    method: 'POST',
    url: 'https://api.test/login',
    body: { u: 'm' },
    assert: ['status = 200', 'json $.token exists'],
    capture: { token: 'json $.token' },
  },
  {
    name: 'orders',
    url: 'https://api.test/orders',
    headers: { Authorization: 'Bearer {{token}}' },
    assert: ['status = 200', 'time < 800'],
  },
]);

describe('api and ping checks', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const create = (fields: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'X',
        type: 'api',
        target: 'https://api.test',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
        ...fields,
      }),
    });

  it('turns written steps into structured rules and keeps the text for editing', async () => {
    const loc = String((await create({ name: 'Order flow', cfg_steps: STEPS })).headers.location);
    assert.match(loc, /^\/checks\//);
    const c = (await ctx.db.query(`SELECT config FROM checks WHERE slug = 'order-flow'`)).rows[0]
      .config;
    assert.equal(c.steps.length, 2);
    assert.deepEqual(c.steps[0].assertions[0], { kind: 'status', op: '=', value: '200' });
    assert.equal(c.steps[0].capture.token, 'json $.token');
    assert.equal(c.steps[1].method, 'GET');
    assert.equal(c.steps_text, STEPS);
    const edit = await ctx.app.inject({ method: 'GET', url: `${loc}/edit`, headers: ADMIN });
    assert.ok(edit.body.includes('&quot;login&quot;'), 'edit form shows the saved steps');
  });

  it('explains bad steps', async () => {
    for (const [steps, msg] of [
      ['not json', /valid JSON/],
      ['[]', /at least one step/],
      ['[{"url":"ftp://x"}]', /needs a &quot;url&quot;/],
      ['[{"url":"https://x","method":"TRACE"}]', /method must be/],
      ['[{"url":"https://x","assert":["bogus"]}]', /Cannot read assertion/],
      ['[{"url":"https://x","capture":{"t":"magic"}}]', /capture &quot;t&quot;/],
    ] as const) {
      const r = await create({ name: 'Bad', cfg_steps: steps });
      assert.equal(r.statusCode, 400, steps);
      assert.match(r.body, msg);
    }
  });

  it('shows step results from a run', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Shown flow',
      type: 'api',
      target: 'https://api.test',
      cfg_steps: STEPS,
    });
    await runCheck(ctx, 'shown-flow', {
      steps: { login: 120, orders: 80 },
      duration_ms: 200,
      data: {
        api_steps: [
          { name: 'login', ok: true, status_code: 200, ms: 120 },
          {
            name: 'orders',
            ok: true,
            status_code: 200,
            ms: 80,
            assertions: [{ text: 'status = 200', ok: true, got: '200' }],
          },
        ],
      },
    });
    const page = (await ctx.app.inject({ method: 'GET', url: loc, headers: ADMIN })).body;
    assertHas(page, 'h2', 'API steps');
    assert.match(page, /login/);
    assert.match(page, /status = 200/);
  });

  it('records ping loss so alert rules on destination loss work', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Ping core',
      type: 'ping',
      target: '10.0.0.1',
      cfg_count: '5',
      cfg_loss_threshold: '20',
    });
    const id = loc.split('/').pop();
    assert.deepEqual(
      (await ctx.db.query('SELECT config FROM checks WHERE id = $1', [id])).rows[0].config,
      { count: 5, loss_threshold: 20 },
    );
    const uid = await runCheck(ctx, 'ping-core', {
      duration_ms: 12,
      data: {
        sent: 5,
        received: 4,
        loss_pct: 20,
        min_ms: 10,
        avg_ms: 12,
        max_ms: 15,
        jitter_ms: 1,
        dest_loss_pct: 20,
      },
    });
    assert.equal(
      Number(
        (await ctx.db.query('SELECT dest_loss_pct FROM runs WHERE uid = $1', [uid])).rows[0]
          .dest_loss_pct,
      ),
      20,
    );
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: loc, headers: ADMIN })).body,
      /4 of 5 replied/,
    );
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'p',
        type: 'ping',
        target: 'h',
        interval_seconds: '60',
        cfg_count: '99',
      }),
    });
    assert.equal(bad.statusCode, 400);
  });
});
