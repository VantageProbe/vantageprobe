import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertText } from './dom';

describe('alerts: one alert, the rule editor, several channels', () => {
  let ctx: TestCtx;
  const calls: string[] = [];
  const post = (url: string, payload: Record<string, string | string[]>, headers = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: new URLSearchParams(
        Object.entries(payload).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]],
        ),
      ).toString(),
    });
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  let a: string;
  let b: string;
  before(async () => {
    ctx = await makeApp({}, async (url) => {
      calls.push(url);
      return { ok: true, status: 200 };
    });
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
    await post('/alerts/channels', { name: 'ops', kind: 'webhook', url: 'https://hooks.test/ops' });
    await post('/alerts/channels', {
      name: 'chat',
      kind: 'webhook',
      url: 'https://hooks.test/chat',
    });
    a = (await ctx.db.query(`SELECT id FROM alert_channels WHERE name = 'ops'`)).rows[0].id;
    b = (await ctx.db.query(`SELECT id FROM alert_channels WHERE name = 'chat'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('tells every channel of a rule, and says so on the alert', async () => {
    const r = await post('/alerts/rules', {
      name: 'Checkout down',
      description: 'Page the on-call',
      scope: 'all',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '2',
      channels: [a, b],
      severity: 'critical',
      renotify_minutes: '30',
      enabled: 'on',
    });
    assert.equal(r.statusCode, 302);
    await runCheck(ctx, 'checkout', { status: 'failed', error: 'connection refused' });
    await runCheck(ctx, 'checkout', { status: 'failed', error: 'connection refused' });
    assert.deepEqual(calls.sort(), ['https://hooks.test/chat', 'https://hooks.test/ops']);
    const ev = (await ctx.db.query(`SELECT * FROM alert_events WHERE state = 'firing'`)).rows;
    assert.equal(ev.length, 1);
    assert.equal(ev[0].detail.told.length, 2);
    assert.ok(ev[0].rule_id && ev[0].check_id && ev[0].agent_id);
  });

  it('shows what tripped, the reading and a timeline on the alert page', async () => {
    const list = (await get('/alerts')).body;
    assertHas(list, 'table.firing');
    assertText(list, 'connection refused');
    const href = /href="(\/alerts\/state\/[^"]+)"/.exec(list)![1];
    const p = await get(href);
    assert.equal(p.statusCode, 200);
    assertText(p.body, 'Checkout down');
    assertText(p.body, 'Page the on-call');
    assertText(p.body, 'fails 2 times in a row');
    assertText(p.body, 'connection refused');
    assertText(p.body, 'Latest runs from');
    assertText(p.body, 'Timeline');
    assertText(p.body, 'Next reminder');
    assertHas(p.body, 'form[action="/alerts/ack"] input[name=note]');
  });

  it('acknowledges with a note, and the note shows everywhere', async () => {
    const s = (await ctx.db.query('SELECT rule_id, check_id, agent_id FROM alert_state')).rows[0];
    const r = await post('/alerts/ack', { ...s, note: 'Rolling back the deploy', back: 'detail' });
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /^\/alerts\/state\//);
    const row = (await ctx.db.query('SELECT acked_by, ack_note FROM alert_state')).rows[0];
    assert.equal(row.ack_note, 'Rolling back the deploy');
    assertText((await get('/alerts')).body, 'Rolling back the deploy');
    const p = (await get(`/alerts/state/${s.rule_id}/${s.check_id}/${s.agent_id}`)).body;
    assertText(p, 'Rolling back the deploy');
    assertText(p, 'Reminders and escalation have stopped');
    assertText(p, '[ACKNOWLEDGED]');
  });

  it('edits a rule, duplicates it, and changes scope', async () => {
    const id = (await ctx.db.query(`SELECT id FROM alert_rules WHERE name = 'Checkout down'`))
      .rows[0].id;
    const edit = (await get(`/alerts/rules/${id}`)).body;
    assertHas(edit, 'input[name=name][value="Checkout down"]');
    assertHas(edit, 'input[name=channels][checked]');
    const r = await post(`/alerts/rules/${id}`, {
      name: 'Checkout down (all regions)',
      scope: 'tag',
      tag: 'production',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '3',
      channels: [b],
      severity: 'error',
      enabled: 'on',
    });
    assert.equal(r.statusCode, 302);
    const row = (await ctx.db.query('SELECT * FROM alert_rules WHERE id = $1', [id])).rows[0];
    assert.equal(row.tag, 'production');
    assert.equal(row.check_id, null);
    assert.equal(row.consecutive, 3);
    assert.equal(row.channel_id, b);
    assert.equal(
      (
        await ctx.db.query(
          'SELECT count(*)::int AS n FROM alert_rule_channels WHERE rule_id = $1',
          [id],
        )
      ).rows[0].n,
      0,
    );
    const bad = await post(`/alerts/rules/${id}`, {
      name: '',
      scope: 'all',
      kind: 'consecutive_failures',
      consecutive: '2',
    });
    assert.equal(bad.statusCode, 400);
    assertText(bad.body, 'Rule needs a name');
    const dup = await post(`/alerts/rules/${id}/duplicate`, {});
    assert.equal(dup.statusCode, 302);
    const copy = (await ctx.db.query(`SELECT * FROM alert_rules WHERE name LIKE '% (copy)'`))
      .rows[0];
    assert.equal(copy.enabled, false, 'a copy starts off, so it cannot alert twice by surprise');
    assert.equal(copy.tag, 'production');
    assert.equal(dup.headers.location, `/alerts/rules/${copy.id}`);
  });

  it('applies a tag rule only to checks with the tag, and a type rule only to that kind', async () => {
    await ctx.db.query(`DELETE FROM alert_rules`);
    await post('/alerts/rules', {
      name: 'Tagged',
      scope: 'tag',
      tag: 'production',
      kind: 'consecutive_failures',
      consecutive: '1',
      channels: [a],
      enabled: 'on',
    });
    await post('/alerts/rules', {
      name: 'Pings',
      scope: 'type',
      check_type: 'ping',
      kind: 'consecutive_failures',
      consecutive: '1',
      channels: [b],
      enabled: 'on',
    });
    await addCheckVia(ctx, { name: 'Tagged one', slug: 'tagged-one' });
    await ctx.db.query(`UPDATE checks SET tags = '{production}' WHERE slug = 'tagged-one'`);
    calls.length = 0;
    await runCheck(ctx, 'checkout', { status: 'failed', error: 'x' });
    assert.deepEqual(calls, [], 'untagged http check: neither rule applies');
    await runCheck(ctx, 'tagged-one', { status: 'failed', error: 'x' });
    assert.deepEqual(calls, ['https://hooks.test/ops']);
  });

  it('handles several rules at once, and the standard set', async () => {
    await post('/alerts/rules/starter', { channel_id: a });
    const names = (await ctx.db.query('SELECT name FROM alert_rules ORDER BY name')).rows.map(
      (r) => r.name,
    );
    for (const n of ['Down from several locations', 'Slower than usual', 'Packet loss'])
      assert.ok(names.includes(n), n);
    await post('/alerts/rules/starter', { channel_id: a });
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules')).rows[0].n,
      names.length,
      'adding the set twice does not double it',
    );
    const ids = (
      await ctx.db.query(
        `SELECT id FROM alert_rules WHERE name IN ('Slower than usual', 'Packet loss')`,
      )
    ).rows.map((r) => r.id);
    await post('/alerts/rules/bulk', { action: 'disable', ids });
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules WHERE NOT enabled')).rows[0]
        .n,
      2,
    );
    await post('/alerts/rules/bulk', { action: 'mute60', ids });
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules WHERE muted_until > now()'))
        .rows[0].n,
      2,
    );
    await post('/alerts/rules/bulk', { action: 'delete', ids });
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules')).rows[0].n,
      names.length - 2,
    );
  });

  it('offers templates and a form with the scope, channels and a live sentence', async () => {
    const f = (await get('/alerts/rules/new?template=slow')).body;
    assertText(f, 'Start from a template');
    assertHas(f, 'input[name=name][value="Slower than usual"]');
    assertHas(f, 'select[name=kind] option[value=duration_anomaly][selected]');
    assertHas(f, 'select[name=scope]');
    assertHas(f, '#rulesays');
  });

  it('deletes a rule from its own page and from the list, asking first, and its open alert goes with it', async () => {
    await post('/alerts/rules', {
      name: 'Throwaway',
      scope: 'all',
      kind: 'duration_over_ms',
      threshold: '24000',
      consecutive: '3',
      severity: 'critical',
      enabled: 'on',
    });
    const id = (await ctx.db.query(`SELECT id FROM alert_rules WHERE name = 'Throwaway'`)).rows[0]
      .id;
    const edit = (await get(`/alerts/rules/${id}`)).body;
    assertHas(
      edit,
      `button[formaction="/alerts/rules/${id}/delete"][data-confirm][formnovalidate]`,
    );
    const list = (await get('/alerts')).body;
    assertHas(list, `form[action="/alerts/rules/${id}/delete"] button[data-confirm]`);
    assertText(list, 'takes over 24 s for 3 runs');
    // the editor posts the whole form to the delete address; the fields are ignored
    const r = await post(`/alerts/rules/${id}/delete`, {
      name: 'Throwaway',
      kind: 'duration_over_ms',
    });
    assert.equal(r.statusCode, 302);
    assert.equal(r.headers.location, '/alerts');
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules WHERE id = $1', [id])).rows[0]
        .n,
      0,
    );
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_state WHERE rule_id = $1', [id]))
        .rows[0].n,
      0,
    );
  });
});
