import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, lookAtRules, makeApp, type TestCtx } from './helpers';
import { METRIC_RULES } from '../src/alertrules';

describe('alert rules on proxy, jitter and clock numbers', () => {
  let ctx: TestCtx;
  let org: string;
  let agent: string;
  let checkId: string;
  let n = 500;
  const sent: { body: string }[] = [];
  const fetchFn = (async (_u: string, i: { body: string }) => {
    sent.push(i);
    return { ok: true, status: 200 };
  }) as never;
  const run = async (data: object, status = 'passed') => {
    const uid = `job-${n++}`;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms, extra) VALUES ($1,$1,now(),$2,$3,$4,'local','hq','c',$5,100,$6)`,
      [uid, checkId, org, agent, status, JSON.stringify({ data })],
    );
  };
  const look = (_run: unknown) =>
    lookAtRules({ db: ctx.db, cfg: ctx.cfg, fetch: fetchFn }, checkId, agent);
  const rule = async (kind: string, threshold: number, consecutive = 1) => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/alerts/rules',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: kind,
        kind,
        threshold: String(threshold),
        consecutive: String(consecutive),
        channel_id: (await ctx.db.query(`SELECT id FROM alert_channels LIMIT 1`)).rows[0].id,
      }),
    });
    assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'C', slug: 'c', target: 'https://c.example.com' });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('take a loss that an agent leaves out for none, and a proxy that was not measured for nothing', () => {
    const { read } = METRIC_RULES.proxy_loss_over_pct;
    const proxy = { used: true, address: 'px:3128' };
    assert.deepEqual(
      [
        { ...proxy, sent: 10, received: 7, loss_pct: 30 },
        { ...proxy, sent: 10, received: 10 },
        proxy,
        { ...proxy, used: false, sent: 10, loss_pct: 30 },
      ].map((p) => read({ proxy: p })),
      [30, 0, null, null],
    );
    assert.equal(read({}), null);
  });

  it('every kind is a rule you can create, and reads the right number', async () => {
    for (const k of Object.keys(METRIC_RULES)) await rule(k, 10, 2);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM alert_rules`)).rows[0].n,
      Object.keys(METRIC_RULES).length,
    );
    const p = (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body;
    for (const re of [
      /packet loss to the proxy over 10% for 2 runs/,
      /latency to the proxy over 10 ms/,
      /jitter to the proxy over 10 ms/,
      /a clock offset over 10 ms/,
      /has jitter over 10 ms/,
    ])
      assert.match(p, re);
    assert.equal(METRIC_RULES.ntp_offset_over_ms.read({ offset_ms: -42 }), 42);
    assert.equal(
      METRIC_RULES.proxy_loss_over_pct.read({ proxy: { used: false, loss_pct: 99 } }),
      null,
      'a run with no proxy has nothing to compare',
    );
    assert.equal(METRIC_RULES.jitter_over_ms.read({ jitter_ms: 'x' }), null);
  });

  it('fires only when the number stays over the limit for the whole window, and resolves when it recovers', async () => {
    await ctx.db.query('DELETE FROM alert_rules');
    await ctx.db.query('DELETE FROM runs');
    await rule('proxy_loss_over_pct', 10, 2);
    const proxy = (loss: number) => ({
      proxy: {
        used: true,
        address: 'p:3128',
        sent: 10,
        received: 10 - loss / 10,
        loss_pct: loss,
        avg_ms: 5,
      },
    });
    await look(await run(proxy(30)));
    assert.equal(sent.length, 0, 'one bad run of two is not enough');
    await look(await run(proxy(40)));
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /FIRING/);
    assert.match(sent[0].body, /packet loss to the proxy over 10% for 2 runs in a row/);
    await look(await run(proxy(50)));
    assert.equal(sent.length, 1, 'still firing: no second message');
    await look(await run(proxy(0)));
    assert.equal(sent.length, 2);
    assert.match(sent[1].body, /RESOLVED/);
    await look(await run({ proxy: { used: false } }));
    await look(await run({ proxy: { used: false } }));
    assert.equal(sent.length, 2, 'no proxy, no alert');
  });

  it('a clock offset in either direction and ping jitter alert', async () => {
    sent.length = 0;
    await ctx.db.query('DELETE FROM alert_rules');
    await ctx.db.query('DELETE FROM runs');
    await ctx.db.query('DELETE FROM alert_state');
    await rule('ntp_offset_over_ms', 50);
    await rule('jitter_over_ms', 20);
    await look(await run({ offset_ms: -120 }));
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /ntp_offset_over_ms/);
    await look(await run({ jitter_ms: 35, offset_ms: 1 })); // the clock is fine again (resolves) and the jitter is too high (fires)
    assert.equal(sent.length, 3);
    assert.ok(sent.some((s) => /RESOLVED/.test(s.body) && /ntp_offset_over_ms/.test(s.body)));
    assert.ok(sent.some((s) => /FIRING/.test(s.body) && /jitter_over_ms/.test(s.body)));
  });
});
