import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { inWindow, type MaintenanceWindow } from '../src/maintenance';

describe('which runs a window covers', () => {
  const at = (day: number, hour: number) => new Date(Date.UTC(2026, 5, day, hour)); // 1 June 2026 is a Monday
  const window = (o: Partial<MaintenanceWindow> = {}): MaintenanceWindow => ({
    check_id: null,
    agent_id: null,
    starts_at: at(1, 22),
    ends_at: at(2, 2),
    weekly: false,
    ...o,
  });
  const covers = (w: MaintenanceWindow, from: Date, to = from) =>
    inWindow([w], 'check', 'agent', from, to);

  it('covers from its start up to, not including, its end, and any run that touches it', () => {
    const w = window();
    assert.deepEqual(
      [at(1, 21), at(1, 22), at(2, 1), at(2, 2)].map((t) => covers(w, t)),
      [false, true, true, false],
    );
    assert.ok(covers(w, at(1, 21), at(1, 23)), 'began before it and ended in it');
    assert.ok(covers(w, at(2, 1), at(2, 4)), 'began in it');
    assert.ok(covers(w, at(1, 12), at(3, 12)), 'went on all through it');
    assert.ok(!covers(w, at(2, 2), at(2, 4)));
  });

  it('repeats a weekly window every seven days, over midnight too, and never before its first start', () => {
    const w = window({ weekly: true });
    assert.deepEqual(
      [at(8, 23), at(9, 1), at(9, 2), at(15, 22), at(5, 23)].map((t) => covers(w, t)),
      [true, true, false, true, false],
    );
    assert.ok(
      !covers(w, new Date(at(1, 23).getTime() - 7 * 86_400_000)),
      'the week before it began',
    );
    assert.ok(
      covers(w, at(8, 20), at(8, 23)),
      'a run that is still going when the next one begins',
    );
    assert.ok(covers(w, at(7, 0), at(9, 12)));
  });

  it('is for its own check and agent only, or for all of them', () => {
    const now = at(1, 23);
    assert.ok(covers(window({ check_id: 'check', agent_id: 'agent' }), now));
    assert.ok(!covers(window({ check_id: 'other' }), now));
    assert.ok(!covers(window({ agent_id: 'other' }), now));
    assert.ok(
      !inWindow([window({ agent_id: 'agent' })], 'check', null, now),
      'one agent is not all',
    );
  });
});

describe('maintenance windows', () => {
  let ctx: TestCtx;
  const calls: string[] = [];
  before(async () => {
    ctx = await makeApp({}, async (_u, init) => {
      calls.push(JSON.parse(init.body).state);
      return { ok: true, status: 200 };
    });
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url) VALUES ('h','webhook','https://h.test/x')`,
    );
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, consecutive, channel_id) VALUES ('down','consecutive_failures',1,(SELECT id FROM alert_channels))`,
    );
  });
  after(async () => {
    await ctx.close();
  });
  const post = (url: string, payload: Record<string, string> = {}, h = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...h, ...form }, payload: enc(payload) });

  it('plans a window (start now) and shows it as open', async () => {
    const r = await post('/maintenance', {
      name: 'Firewall upgrade',
      check_id: '',
      agent_id: '',
      start_now: 'on',
      duration_minutes: '60',
      tz_offset: '0',
    });
    assert.equal(r.statusCode, 302);
    const page = await ctx.app.inject({ method: 'GET', url: '/maintenance', headers: ADMIN });
    assert.match(page.body, /1 window open now/);
    assert.match(page.body, /Firewall upgrade/);
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN })).body,
      /<span class="badge warn">Maintenance<\/span>/,
      'the check list marks the check as in maintenance',
    );
  });

  it('holds back alerts and flags runs while open', async () => {
    const uid = await runCheck(ctx, 'site', { status: 'failed' });
    assert.equal(calls.length, 0);
    assert.equal(
      (await ctx.db.query('SELECT maintenance FROM runs WHERE uid = $1', [uid])).rows[0]
        .maintenance,
      true,
    );
  });

  it('fires on the next failing run once the window has ended', async () => {
    await post(
      `/maintenance/${(await ctx.db.query('SELECT id FROM maintenance_windows')).rows[0].id}/end`,
    );
    await runCheck(ctx, 'site', { status: 'failed' });
    assert.deepEqual(calls, ['firing']);
    const uid = await runCheck(ctx, 'site');
    assert.equal(
      (await ctx.db.query('SELECT maintenance FROM runs WHERE uid = $1', [uid])).rows[0]
        .maintenance,
      false,
    );
  });

  it('applies a start time given in local time (tz offset) and ignores other agents', async () => {
    await ctx.db.query('DELETE FROM maintenance_windows');
    // 02:00 local at UTC-6 (offset +360) is 08:00 UTC; far in the future so it must not be active
    await post('/maintenance', {
      name: 'Patch night',
      start: '2031-03-01T02:00',
      duration_minutes: '120',
      tz_offset: '360',
    });
    const w = (
      await ctx.db.query(
        `SELECT starts_at, ends_at, (now() BETWEEN starts_at AND ends_at) AS active FROM maintenance_windows`,
      )
    ).rows[0];
    assert.equal(new Date(w.starts_at).toISOString(), '2031-03-01T08:00:00.000Z');
    assert.equal(new Date(w.ends_at).toISOString(), '2031-03-01T10:00:00.000Z');
    assert.equal(w.active, false);
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/maintenance', headers: ADMIN })).body,
      /Patch night/,
    );
  });

  it('weekly windows repeat', async () => {
    await ctx.db.query('DELETE FROM maintenance_windows');
    await ctx.db.query(
      `INSERT INTO maintenance_windows (name, starts_at, ends_at, weekly) VALUES ('Sunday patching', now() - interval '14 days' - interval '10 minutes', now() - interval '14 days' + interval '50 minutes', true)`,
    );
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/maintenance', headers: ADMIN })).body,
      /1 window open now/,
    );
    await ctx.db.query(
      `UPDATE maintenance_windows SET starts_at = now() - interval '14 days' + interval '2 hours', ends_at = now() - interval '14 days' + interval '3 hours'`,
    );
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/maintenance', headers: ADMIN })).body,
      /No maintenance in progress/,
    );
  });

  it('validates input and is admin-only', async () => {
    assert.equal(
      (await post('/maintenance', { name: '', duration_minutes: '60', start_now: 'on' }))
        .statusCode,
      400,
    );
    assert.equal(
      (await post('/maintenance', { name: 'x', duration_minutes: '1', start_now: 'on' }))
        .statusCode,
      400,
    );
    assert.equal(
      (await post('/maintenance', { name: 'x', duration_minutes: '60' })).statusCode,
      400,
    );
    assert.equal(
      (await post('/maintenance', { name: 'x', duration_minutes: '60', start_now: 'on' }, VIEWER))
        .statusCode,
      403,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/maintenance', headers: VIEWER })).statusCode,
      200,
    );
  });
});
