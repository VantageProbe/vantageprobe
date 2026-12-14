import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, enc, form, makeApp, runPage, type TestCtx } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { assertHas, assertLacks, assertText } from './dom';

describe('redirects on the check page', () => {
  let ctx: TestCtx;
  let id = '';
  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Shop home',
        type: 'http',
        target: 'http://shop.example.com/',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    id = (r.headers.location as string).split('/').pop()!;
  });
  after(async () => {
    await ctx.close();
  });
  const run = async (data: Record<string, unknown>) => {
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
    );
    await scheduleTick(ctx.db);
    const l = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.equal(l.statusCode, 200);
    const p = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: l.json().job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 400,
        data,
      },
    });
    assert.equal(p.statusCode, 200, p.body);
    return (await ctx.app.inject({ method: 'GET', url: `/checks/${id}`, headers: ADMIN })).body;
  };

  it('shows the chain a request went through, with its facts, drawn by the path ribbon', async () => {
    const body = await run({
      status_code: 200,
      final_url: 'https://www.shop.example.com/',
      redirects: {
        count: 2,
        total_ms: 200,
        hops: [
          {
            from: 'http://shop.example.com/',
            status: 301,
            to: 'https://shop.example.com/',
            ms: 120,
          },
          {
            from: 'https://shop.example.com/',
            status: 302,
            to: 'https://www.shop.example.com/',
            ms: 80,
          },
        ],
      },
    });
    assertHas(body, 'h2', 'Redirects');
    assertText(body, '2 redirects');
    assertText(body, '200 ms spent redirecting');
    const spec = JSON.parse(
      /class="pr" data-spec="([^"]*)" aria-label="Redirects/
        .exec(body)![1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'"),
    );
    assert.equal(spec.nodes.length, 3);
    assert.equal(spec.links[0].label, '301 · 120 ms');
  });

  it('shows nothing for a request that was not redirected, and survives a malformed chain', async () => {
    assertLacks(await run({ status_code: 200, final_url: 'https://x.test/' }), 'h2', 'Redirects');
    assertLacks(
      await run({ status_code: 200, redirects: { hops: [null, 7, { from: 1, to: 2 }] } }),
      'h2',
      'Redirects',
    );
    assertLacks(await run({ status_code: 200, redirects: 'nope' }), 'h2', 'Redirects');
  });

  it('escapes addresses that try to break out of the page', async () => {
    const body = await run({
      status_code: 200,
      redirects: {
        hops: [
          {
            from: 'https://a.test/"><script>alert(1)</script>',
            status: 301,
            to: 'https://b.test/',
            ms: 5,
          },
        ],
      },
    });
    assert.ok(!body.includes('<script>alert(1)'));
  });
});

describe('experience score on the run and check pages', () => {
  let ctx: TestCtx;
  let id = '';
  let uid = '';
  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Score me',
        type: 'http',
        target: 'https://score.example.com/',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    id = (r.headers.location as string).split('/').pop()!;
    for (let i = 0; i < 6; i++) {
      // enough history for a usual duration (500 ms)
      await ctx.db.query(
        `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
      );
      await scheduleTick(ctx.db);
      const l = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      const dur = i < 5 ? 500 : 2000; // the last run takes four times as long as usual
      const p = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/agent/results',
        headers: AGENT_AUTH,
        payload: {
          job_id: l.json().job_id,
          status: 'passed',
          started_at: new Date(Date.now() - (6 - i) * 60_000).toISOString(),
          duration_ms: dur,
        },
      });
      assert.equal(p.statusCode, 200, p.body);
      uid = `job-${l.json().job_id}`;
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('shows the score of a run and what it is made of, judged against the usual duration', async () => {
    const body = (await runPage(ctx.app, uid)).body;
    assertHas(body, '[class^="card score "]');
    assert.match(body, /Experience score/);
    assert.match(body, /What it is made of/);
    assert.match(body, /4\.0 times the usual 500 ms/);
    const n = Number(/aria-label="Experience score (\d+) out of 100"/.exec(body)![1]);
    assert.ok(n >= 60 && n < 85, `a passing but slow run scores in the middle: ${n}`);
  });
  it('is on the check page too, and an on-demand test is not scored', async () => {
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: `/checks/${id}`, headers: ADMIN })).body,
      /Experience score/,
    );
    await ctx.db.query(`UPDATE runs SET manual = true WHERE uid = $1`, [uid]);
    assertLacks((await runPage(ctx.app, uid)).body, '[class^="card score "]');
  });
});
