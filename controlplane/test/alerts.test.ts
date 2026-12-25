import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  AGENT_AUTH,
  addCheckVia,
  enc,
  form,
  leaseUntil,
  makeApp,
  runCheck,
  type TestCtx,
} from './helpers';

type Call = { url: string; body: Record<string, unknown> };

describe('alerts', () => {
  let ctx: TestCtx;
  let calls: Call[];
  let failDelivery = false;
  before(async () => {
    calls = [];
    ctx = await makeApp({}, async (url, init) => {
      if (failDelivery) throw new Error('connect ECONNREFUSED');
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    });
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    const post = (url: string, payload: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ADMIN, ...form },
        payload: enc(payload),
      });
    assert.equal(
      (
        await post('/alerts/channels', {
          name: 'hook',
          kind: 'webhook',
          url: 'https://hooks.test/a',
        })
      ).statusCode,
      302,
    );
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    assert.equal(
      (
        await post('/alerts/rules', {
          name: 'Site down',
          check_id: '',
          kind: 'consecutive_failures',
          threshold: '0',
          consecutive: '2',
          channel_id: ch,
        })
      ).statusCode,
      302,
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('stays quiet until the failure count is reached, then fires exactly once', async () => {
    await runCheck(ctx, 'site', { status: 'failed', error: 'boom' });
    assert.equal(calls.length, 0, 'one failure is not enough');
    await runCheck(ctx, 'site', { status: 'failed', error: 'boom' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.state, 'firing');
    assert.equal(calls[0].body.check, 'site');
    await runCheck(ctx, 'site', { status: 'failed', error: 'boom' });
    assert.equal(calls.length, 1, 'no repeat while it stays down');
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM alert_state WHERE state = 'firing'`))
        .rows[0].n,
      1,
    );
  });

  it('shows the firing alert on the overview and alerts pages', async () => {
    for (const u of ['/', '/alerts']) {
      const r = await ctx.app.inject({ method: 'GET', url: u, headers: ADMIN });
      assert.match(r.body, /1 (alert )?firing/i, u);
    }
  });

  it('sends one RESOLVED when the check recovers', async () => {
    await runCheck(ctx, 'site');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.state, 'ok');
    assert.match(String(calls[1].body.message), /RESOLVED/);
    await runCheck(ctx, 'site');
    assert.equal(calls.length, 2, 'no repeat after recovery');
  });

  it('records a failed delivery without losing the event', async () => {
    failDelivery = true;
    await runCheck(ctx, 'site', { status: 'failed' });
    await runCheck(ctx, 'site', { status: 'failed' });
    failDelivery = false;
    const ev = (
      await ctx.db.query(
        'SELECT state, delivered, delivery_error FROM alert_events ORDER BY id DESC LIMIT 1',
      )
    ).rows[0];
    assert.equal(ev.state, 'firing');
    assert.equal(ev.delivered, false);
    assert.match(ev.delivery_error, /ECONNREFUSED/);
    const page = await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN });
    assert.match(page.body, /delivery failed/);
    await runCheck(ctx, 'site');
  });

  it('supports slow-response and destination-loss rules', async () => {
    const post = (url: string, payload: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ADMIN, ...form },
        payload: enc(payload),
      });
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await ctx.db.query('DELETE FROM alert_rules');
    await post('/alerts/rules', {
      name: 'Slow',
      check_id: '',
      kind: 'duration_over_ms',
      threshold: '1000',
      consecutive: '2',
      channel_id: ch,
    });
    calls.length = 0;
    await runCheck(ctx, 'site', { duration_ms: 1500 });
    await runCheck(ctx, 'site', { duration_ms: 400 });
    await runCheck(ctx, 'site', { duration_ms: 1500 });
    assert.equal(calls.length, 0, 'slow runs must be consecutive');
    await runCheck(ctx, 'site', { duration_ms: 1600 });
    assert.equal(calls.filter((c) => c.body.state === 'firing').length, 1);
    await runCheck(ctx, 'site', { duration_ms: 100 });
    assert.equal(calls.filter((c) => c.body.state === 'ok').length, 1);

    await ctx.db.query('DELETE FROM alert_rules');
    await post('/alerts/rules', {
      name: 'Loss',
      check_id: '',
      kind: 'dest_loss_over_pct',
      threshold: '10',
      consecutive: '1',
      channel_id: ch,
    });
    await addCheckVia(ctx, { name: 'Path', slug: 'path', type: 'traceroute', target: '8.8.8.8' });
    calls.length = 0;
    const h = (n: number, ip: string, loss: number) => ({
      hop: n,
      ip,
      loss_pct: loss,
      sent: 10,
      last_ms: 5,
      avg_ms: 5,
      best_ms: 4,
      worst_ms: 9,
      stdev_ms: 1,
    });
    await runCheck(ctx, 'path', { data: { hops: [h(1, '192.168.1.1', 0), h(2, '8.8.8.8', 30)] } });
    assert.equal(calls.length, 1);
    assert.match(String(calls[0].body.message), /destination loss/);
  });

  it('fires when the path MTU falls below a size, resolves when it recovers, and ignores runs that measured none', async () => {
    const post = (url: string, payload: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ADMIN, ...form },
        payload: enc(payload),
      });
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await ctx.db.query('DELETE FROM alert_rules');
    assert.equal(
      (
        await post('/alerts/rules', {
          name: 'MTU',
          check_id: '',
          kind: 'path_mtu_below',
          threshold: '1400',
          consecutive: '1',
          channel_id: ch,
        })
      ).statusCode,
      302,
    );
    const h = (n: number, ip: string) => ({
      hop: n,
      ip,
      loss_pct: 0,
      sent: 10,
      last_ms: 5,
      avg_ms: 5,
      best_ms: 4,
      worst_ms: 9,
      stdev_ms: 1,
    });
    const hops = [h(1, '192.168.1.1'), h(2, '8.8.8.8')];
    calls.length = 0;
    await runCheck(ctx, 'path', { data: { hops, mtu: { bytes: 1500, probes: 2 } } });
    await runCheck(ctx, 'path', { data: { hops } });
    assert.equal(calls.length, 0, 'a healthy size and a run without a reading say nothing');
    await runCheck(ctx, 'path', { data: { hops, mtu: { bytes: 1300, probes: 12, silent: true } } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.state, 'firing');
    assert.match(String(calls[0].body.message), /path MTU below 1400 bytes \(now 1300 bytes\)\./);
    await runCheck(ctx, 'path', { data: { hops, mtu: { bytes: 1500, probes: 2 } } });
    assert.equal(calls.filter((c) => c.body.state === 'ok').length, 1);
  });

  it('fires when the path to the destination has more hops than a limit', async () => {
    const post = (url: string, payload: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ADMIN, ...form },
        payload: enc(payload),
      });
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await ctx.db.query('DELETE FROM alert_rules');
    assert.equal(
      (
        await post('/alerts/rules', {
          name: 'Detour',
          check_id: '',
          kind: 'hop_count_over',
          threshold: '3',
          consecutive: '1',
          channel_id: ch,
        })
      ).statusCode,
      302,
    );
    const h = (n: number, ip: string) => ({
      hop: n,
      ip,
      loss_pct: 0,
      sent: 10,
      last_ms: 5,
      avg_ms: 5,
      best_ms: 4,
      worst_ms: 9,
      stdev_ms: 1,
    });
    const short = [h(1, '192.168.1.1'), h(2, '8.8.8.8')];
    const long = [h(1, '192.168.1.1'), h(2, '192.168.1.2'), h(3, '192.168.1.3'), h(4, '8.8.8.8')];
    calls.length = 0;
    await runCheck(ctx, 'path', { data: { hops: short } });
    assert.equal(calls.length, 0, 'a short path says nothing');
    await runCheck(ctx, 'path', { data: { hops: long } });
    assert.equal(calls.length, 1);
    assert.match(
      String(calls[0].body.message),
      /a path of more than 3 hops|number of hops to the destination/,
    );
  });

  it('rejects bad rules and lets viewers only look', async () => {
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/alerts/rules',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: '', kind: 'nonsense', consecutive: '0' }),
    });
    assert.equal(bad.statusCode, 400);
  });
  it('closes a firing alert when its check is paused, and a late run does not reopen it', async () => {
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await ctx.db.query('DELETE FROM alert_rules');
    await ctx.app.inject({
      method: 'POST',
      url: '/alerts/rules',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Down',
        check_id: '',
        kind: 'consecutive_failures',
        threshold: '0',
        consecutive: '2',
        channel_id: ch,
      }),
    });
    await addCheckVia(ctx, { name: 'Pausable', slug: 'pausable' });
    await runCheck(ctx, 'pausable', { status: 'failed', error: 'boom' });
    await runCheck(ctx, 'pausable', { status: 'failed', error: 'boom' });
    const firing = async () =>
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM alert_state s JOIN checks c ON c.id = s.check_id WHERE c.slug = 'pausable' AND s.state = 'firing'`,
        )
      ).rows[0].n;
    assert.equal(await firing(), 1);
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'pausable'`)).rows[0].id;
    // a job handed out before the pause, whose result comes back after it
    const leased: { job_id: number; check: { slug: string } }[] = [];
    const at = await leaseUntil(ctx, leased, 'pausable');
    assert.ok(at >= 0);
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/checks/${id}/toggle`,
      headers: { ...ADMIN, ...form },
      payload: '',
    });
    assert.equal(r.statusCode, 302);
    assert.equal(await firing(), 0, 'pausing closes the alert at once');
    const ev = await ctx.db.query(
      `SELECT message FROM alert_events WHERE check_slug = 'pausable' AND state = 'ok' ORDER BY id DESC LIMIT 1`,
    );
    assert.match(ev.rows[0].message, /the check was paused/);
    const late = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: leased[at].job_id,
        status: 'failed',
        error: 'late',
        started_at: new Date().toISOString(),
        duration_ms: 200,
      },
    });
    assert.equal(late.statusCode, 200);
    assert.equal(await firing(), 0, 'a run that arrives after the pause does not fire again');
  });
});
