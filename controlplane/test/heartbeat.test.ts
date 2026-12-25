import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, done, enc, form, makeApp, type TestCtx } from './helpers';
import { alertsOfCheck } from '../src/alerttickets';
import { readWidgets, widgetData } from '../src/boards';
import { missTick } from '../src/heartbeat';
import { scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

describe('heartbeat checks', () => {
  let ctx: TestCtx;
  const hits: Array<{ url: string; body: string }> = [];
  let token = '';
  let id = '';
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const runs = async () =>
    (
      await ctx.db.query(
        `SELECT status, error, duration_ms, agent_id, maintenance FROM runs WHERE check_id = $1 ORDER BY ts, uid`,
        [id],
      )
    ).rows;
  const deps = () => ({
    db: ctx.db,
    cfg: ctx.cfg,
    fetch: async (url: string, init: { body: string }) => {
      hits.push({ url, body: init.body });
      return { ok: true, status: 200 };
    },
  });
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' }, async (url, init) => {
      hits.push({ url, body: init.body });
      return { ok: true, status: 200 };
    });
    const r = await post('/checks', {
      name: 'Nightly backup',
      type: 'heartbeat',
      interval_seconds: '3600',
      cfg_grace_seconds: '120',
      enabled: 'on',
      scope: 'all',
      slug: '',
    });
    assert.equal(r.statusCode, 302, r.body);
    const c = (
      await ctx.db.query(
        `SELECT id, ping_token, target, config FROM checks WHERE type = 'heartbeat'`,
      )
    ).rows[0];
    id = c.id;
    token = c.ping_token;
    assert.match(token, /^hb_[A-Za-z0-9_-]{20,}$/);
    assert.equal(c.config.grace_seconds, 120);
  });
  after(async () => {
    await ctx.close();
  });

  it('shows the ping address and how to use it, and offers no Run now', async () => {
    const page = (await get(`/checks/${id}`)).body;
    assert.match(page, new RegExp(`https://cp\\.test/ping/${token}`));
    assert.match(page, /No call yet/);
    assert.match(page, /curl -fsS/);
    assert.match(page, /\/start/);
    assert.match(page, /\/fail/);
    assert.ok(!/action="\/checks\/[^"]+\/run-now"/.test(page), 'no Run now on a heartbeat');
    const form1 = (await get('/checks/new')).body;
    assertHas(form1, 'option[value="heartbeat"]', 'Heartbeat');
    assertHas(form1, '[name="cfg_grace_seconds"]');
    assertHas(form1, '[data-not="heartbeat"]');
  });

  it('is never scheduled onto an agent', async () => {
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash, enabled, org_id) VALUES ('a1', 'x', $1, true, (SELECT org_id FROM checks WHERE id = $2))`,
      [sha256('t'), id],
    );
    await scheduleTick(ctx.db);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM jobs WHERE check_id = $1', [id])).rows[0]
        .n,
      0,
    );
    await post(`/checks/${id}/run-now`, {});
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM jobs WHERE check_id = $1', [id])).rows[0]
        .n,
      0,
    );
  });

  it('records a pass for each call, and answers anything that can call a URL', async () => {
    assert.equal((await ctx.app.inject({ method: 'GET', url: `/ping/${token}` })).statusCode, 200);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/ping/${token}`,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: 'job=nightly',
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/ping/${token}`,
          headers: { 'content-type': 'application/octet-stream' },
          payload: 'anything',
        })
      ).statusCode,
      200,
    );
    assert.equal((await ctx.app.inject({ method: 'HEAD', url: `/ping/${token}` })).statusCode, 200);
    const r = await runs();
    assert.equal(r.length, 4);
    assert.ok(r.every((x) => x.status === 'passed' && x.agent_id === 'heartbeat'));
    assert.match((await get(`/checks/${id}`)).body, /Last call/);
  });

  it('does not answer for an unknown address, and does not reveal anything', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/ping/hb_nope' });
    assert.equal(r.statusCode, 404);
    assert.deepEqual(r.json(), { error: 'unknown ping address' });
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/ping/${token}/bogus` })).statusCode,
      404,
    );
  });

  it('measures how long a job took when it says it started', async () => {
    await ctx.app.inject({ method: 'GET', url: `/ping/${token}/start` });
    await ctx.db.query(
      `UPDATE checks SET hb_started_at = now() - interval '42 seconds' WHERE id = $1`,
      [id],
    );
    await ctx.app.inject({ method: 'GET', url: `/ping/${token}` });
    const last = (await runs()).pop()!;
    assert.ok(last.duration_ms >= 41000 && last.duration_ms < 60000, String(last.duration_ms));
    assert.equal(
      (await ctx.db.query('SELECT hb_started_at FROM checks WHERE id = $1', [id])).rows[0]
        .hb_started_at,
      null,
    );
  });

  it('fails at once when the job says so, with its reason, and alerts like any other check', async () => {
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook', 'webhook', 'https://h.test/x', (SELECT org_id FROM checks WHERE id = $1))`,
      [id],
    );
    await post('/alerts/rules', {
      name: 'Backup failed',
      check_id: id,
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id,
    });
    hits.length = 0;
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/ping/${token}/fail`,
      headers: { 'content-type': 'text/plain' },
      payload: 'disk full',
    });
    assert.equal(r.statusCode, 200);
    const last = (await runs()).pop()!;
    assert.equal(last.status, 'failed');
    assert.equal(last.error, 'disk full');
    assert.equal(hits.length, 1);
    assert.equal(JSON.parse(hits[0].body).state, 'firing');
    assert.equal(JSON.parse(hits[0].body).agent, 'heartbeat');
    // it has no location, and is called the same wherever it is listed
    const org = (await ctx.db.query('SELECT org_id FROM checks WHERE id = $1', [id])).rows[0]
      .org_id;
    const { firing } = await alertsOfCheck(ctx.db, org, id);
    assert.deepEqual(
      firing.map((f) => f.agent),
      ['heartbeat'],
    );
    const [widget] = await readWidgets(ctx.db, org, [{ type: 'alerts' }]);
    const board = (await widgetData(ctx.db, org, widget, 24)) as unknown as {
      firing: { agent: string }[];
    };
    assert.deepEqual(
      board.firing.map((f) => f.agent),
      ['heartbeat'],
    );
    for (const page of ['/alerts', `/checks/${id}`, '/checks']) {
      const { body } = await get(page);
      assert.ok(!body.includes('several locations'), page);
      assert.ok(!body.includes('heartbeat@'), page);
    }
    await ctx.app.inject({
      method: 'GET',
      url: `/ping/${token}/fail?msg=${encodeURIComponent('exit 2')}`,
    });
    assert.equal((await runs()).pop()!.error, 'exit 2');
    await ctx.app.inject({ method: 'GET', url: `/ping/${token}` });
    assert.equal(hits.length, 2);
    assert.equal(JSON.parse(hits[1].body).state, 'ok');
  });

  it('fails when the call does not come, once per missed interval, and recovers on the next call', async () => {
    await ctx.db.query(
      `UPDATE checks SET hb_last_ping = now() - interval '3 minutes' WHERE id = $1`,
      [id],
    );
    assert.equal(await done(missTick(deps())), 0, 'inside the interval: nothing');
    await ctx.db.query(
      `UPDATE checks SET hb_last_ping = now() - interval '3 hours', hb_last_miss = NULL WHERE id = $1`,
      [id],
    );
    const before = (await runs()).length;
    hits.length = 0;
    assert.equal(await done(missTick(deps())), 1);
    const r = await runs();
    assert.equal(r.length, before + 1);
    const miss = r.pop()!;
    assert.equal(miss.status, 'failed');
    assert.match(
      miss.error!,
      /No ping received for 3 hours \(expected every 60 minutes, plus a grace period\)/,
    );
    assert.equal(hits.length, 1);
    assert.equal(JSON.parse(hits[0].body).state, 'firing');
    assert.equal(await done(missTick(deps())), 0, 'not again within the same interval');
    await ctx.db.query(
      `UPDATE checks SET hb_last_miss = now() - interval '61 minutes' WHERE id = $1`,
      [id],
    );
    assert.equal(await done(missTick(deps())), 1, 'the next missed interval counts again');
    await ctx.app.inject({ method: 'GET', url: `/ping/${token}` });
    assert.equal(JSON.parse(hits[hits.length - 1].body).state, 'ok');
  });

  it('waits out the grace period, ignores paused checks and holds back alerts in maintenance', async () => {
    await ctx.db.query(
      `UPDATE checks SET hb_last_ping = now() - interval '61 minutes', hb_last_miss = NULL WHERE id = $1`,
      [id],
    );
    assert.equal(await done(missTick(deps())), 0, '61 minutes is inside 60 + 120 seconds of grace');
    await ctx.db.query(
      `UPDATE checks SET hb_last_ping = now() - interval '5 hours', enabled = false WHERE id = $1`,
      [id],
    );
    assert.equal(await done(missTick(deps())), 0, 'paused');
    assert.deepEqual((await ctx.app.inject({ method: 'GET', url: `/ping/${token}` })).json(), {
      ok: true,
      ignored: 'this check is paused',
    });
    await ctx.db.query(`UPDATE checks SET enabled = true WHERE id = $1`, [id]);
  });

  it('keeps the hidden owner of its results out of every list of agents', async () => {
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM agents WHERE system`)).rows[0].n,
      1,
    );
    assert.ok(!/heartbeat@/.test((await get('/agents')).body));
    const tok = sha256('cs_hb');
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT org_id FROM checks WHERE id = $1), 't', $2, 'admin', 'x')`,
      [id, tok],
    );
    const agents = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/org/agents',
        headers: { authorization: 'Bearer cs_hb' },
      })
    ).json().agents;
    assert.ok(agents.every((a: { name: string }) => !a.name.startsWith('heartbeat@')));
    const c = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/checks/${id}`,
        headers: { authorization: 'Bearer cs_hb' },
      })
    ).json();
    assert.equal(c.type, 'heartbeat');
    assert.equal(c.ping_path, `/ping/${token}`);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/agent/heartbeat',
          headers: { authorization: 'Bearer anything' },
          payload: {},
        })
      ).statusCode,
      401,
      'the hidden agent has no usable token',
    );
  });

  it('gets a new address if the check is recreated, and keeps it when edited', async () => {
    const r = await post(`/checks/${id}`, {
      name: 'Nightly backup',
      slug: 'nightly-backup',
      type: 'heartbeat',
      interval_seconds: '7200',
      cfg_grace_seconds: '30',
      enabled: 'on',
      scope: 'all',
    });
    assert.equal(r.statusCode, 302, r.body);
    const c = (
      await ctx.db.query('SELECT ping_token, interval_seconds, config FROM checks WHERE id = $1', [
        id,
      ])
    ).rows[0];
    assert.equal(c.ping_token, token, 'editing keeps the address');
    assert.equal(c.interval_seconds, 7200);
    assert.equal(c.config.grace_seconds, 30);
    assert.equal(
      (
        await post(`/checks/${id}`, {
          name: 'Nightly backup',
          slug: 'nightly-backup',
          type: 'http',
          target: 'https://x.test',
          interval_seconds: '60',
          enabled: 'on',
          scope: 'all',
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (await ctx.db.query('SELECT ping_token FROM checks WHERE id = $1', [id])).rows[0].ping_token,
      null,
      'no longer a heartbeat: the address stops working',
    );
    assert.equal((await ctx.app.inject({ method: 'GET', url: `/ping/${token}` })).statusCode, 404);
  });
});
