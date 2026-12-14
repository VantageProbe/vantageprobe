import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { BoardError, readWidgets, widgetsFromForm, widgetData } from '../src/boards';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

describe('boards: reading widgets', () => {
  let ctx: TestCtx;
  let orgId = '';
  let checkId = '';
  let sloId = '';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      group_name: 'shop',
      tags: 'prod',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    sloId = (
      await ctx.db.query(
        `INSERT INTO slos (org_id, name, objective, window_days, check_id) VALUES ($1, 'Checkout SLO', 99.9, 30, $2) RETURNING id`,
        [orgId, checkId],
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });
  const read = (w: unknown) => readWidgets(ctx.db, orgId, w);
  const refuses = async (w: unknown, re: RegExp) =>
    assert.rejects(read(w), (e) => e instanceof BoardError && re.test(e.message));

  it('accepts every kind, resolving checks and SLOs by slug, name or id', async () => {
    const w = await read([
      {
        type: 'stat',
        title: 'Availability',
        w: 2,
        check: 'checkout',
        metric: 'availability',
        range: '7d',
      },
      { type: 'stat', metric: 'p95', group: 'shop' },
      { type: 'stat', metric: 'runs', tag: 'PROD' },
      { type: 'chart', check: checkId, metric: 'vital:lcp_ms' },
      { type: 'status', group: 'shop' },
      { type: 'alerts' },
      { type: 'slo', slo: 'Checkout SLO' },
      { type: 'slo', slo: sloId },
      { type: 'text', text: 'Runbook: https://wiki.example.com' },
    ]);
    assert.deepEqual(w[0], {
      type: 'stat',
      title: 'Availability',
      w: 2,
      check: checkId,
      metric: 'availability',
      range: '7d',
    });
    assert.deepEqual([w[1].group, w[1].range, w[1].w], ['shop', 'board', 1]);
    assert.equal(w[2].tag, 'prod');
    assert.deepEqual([w[3].check, w[3].metric], [checkId, 'vital:lcp_ms']);
    assert.equal(w[6].slo, sloId);
    assert.equal(w[7].slo, sloId);
  });
  it('refuses what cannot be drawn', async () => {
    await refuses('nope', /must be a list/);
    await refuses([{ type: 'gauge' }], /Widget 1: the type must be one of/);
    await refuses([{ type: 'stat', metric: 'speed' }], /the number must be one of/);
    await refuses([{ type: 'stat', metric: 'p95', range: '1y' }], /the period must be/);
    await refuses([{ type: 'stat', check: 'nonexistent' }], /there is no check “nonexistent”/);
    await refuses([{ type: 'chart', metric: 'total' }], /choose the check to draw/);
    await refuses(
      [{ type: 'chart', check: 'checkout', metric: 'vital:nope' }],
      /choose what the chart shows/,
    );
    await refuses([{ type: 'slo', slo: 'nope' }], /choose an SLO/);
    await refuses([{ type: 'text', text: '  ' }], /needs some text/);
    await refuses(new Array(25).fill({ type: 'alerts' }), /at most 24/);
    assert.deepEqual(
      (await read([{ type: 'alerts', w: 9, title: 'x'.repeat(200) }]))[0].w,
      1,
      'an unknown width becomes narrow',
    );
    assert.equal((await read([{ type: 'alerts', title: 'x'.repeat(200) }]))[0].title.length, 80);
  });
  it('never reaches into another team', async () => {
    const other = (
      await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other', 'Other') RETURNING id`)
    ).rows[0].id;
    const oc = (
      await ctx.db.query(
        `INSERT INTO checks (name, slug, type, target, interval_seconds, org_id) VALUES ('Theirs', 'theirs', 'http', 'https://x.test', 60, $1) RETURNING id`,
        [other],
      )
    ).rows[0].id;
    await refuses([{ type: 'stat', check: oc }], /there is no check/);
    await refuses([{ type: 'chart', check: 'theirs' }], /there is no check/);
  });
  it('reads aligned form fields into widgets', () => {
    const w = widgetsFromForm({
      w_type: ['stat', 'text'],
      w_title: ['A', 'B'],
      w_w: ['2', '1'],
      w_check: ['', ''],
      w_group: ['g', ''],
      w_tag: ['', ''],
      w_range: ['board', 'board'],
      w_slo: ['', ''],
      w_text: ['', 'hello'],
    });
    assert.equal(w.length, 2);
    assert.deepEqual(
      [(w[1] as { type: string; text: string }).type, (w[1] as { text: string }).text],
      ['text', 'hello'],
    );
    assert.deepEqual(widgetsFromForm({}), []);
    assert.equal(widgetsFromForm({ w_type: 'alerts', w_title: 'One' }).length, 1);
  });
  it('computes the numbers from real runs, left out of maintenance and on-demand tests', async () => {
    const agent = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('a', 'x', 'h', $1) RETURNING id`,
        [orgId],
      )
    ).rows[0].id;
    const add = (n: number, status: string, ms: number, over: Record<string, boolean> = {}) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, test_id, status, duration_ms, maintenance, manual) SELECT 'w'||g||'${status}${ms}', 'x', now() - interval '10 minutes', $1, $2, 'a', 'checkout', $3, $4, $5, $6 FROM generate_series(1, $7) g`,
        [checkId, agent, status, ms, !!over.maintenance, !!over.manual, n],
      );
    await add(8, 'passed', 100);
    await add(2, 'failed', 5000);
    await add(5, 'failed', 9, { maintenance: true });
    await add(5, 'failed', 9, { manual: true });
    const stat = (metric: string) =>
      widgetData(
        ctx.db,
        orgId,
        { type: 'stat', title: '', w: 1, check: checkId, metric, range: 'board' },
        24,
      ) as Promise<{ data: { value: number; runs: number } }>;
    assert.equal((await stat('availability')).data.value, 80);
    assert.equal((await stat('runs')).data.value, 10);
    assert.equal((await stat('failed')).data.value, 2);
    assert.equal((await stat('p95')).data.value, 100);
    const none = (await widgetData(
      ctx.db,
      orgId,
      {
        type: 'stat',
        title: '',
        w: 1,
        group: 'nothing-here',
        metric: 'availability',
        range: 'board',
      },
      24,
    )) as { data: { value: number | null } };
    assert.equal(none.data.value, null);
  });
});

describe('boards: the pages and the API', () => {
  let ctx: TestCtx;
  let checkId = '';
  let orgId = '';
  const post = (
    url: string,
    payload: Record<string, string | string[]>,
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
  const api = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    ctx.app.inject({
      method,
      url: `/api/v1/org${url}`,
      headers:
        payload === undefined
          ? { authorization: 'Bearer cs_boards' }
          : { authorization: 'Bearer cs_boards', 'content-type': 'application/json' },
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });
  const boardId = async (name: string) =>
    (await ctx.db.query('SELECT id FROM boards WHERE name = $1', [name])).rows[0]?.id as string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
    await addCheckVia(ctx, { name: 'Search', slug: 'search' });
    const c = (await ctx.db.query(`SELECT id, org_id FROM checks WHERE slug = 'checkout'`)).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    const agent = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('a', 'x', 'h', $1) RETURNING id`,
        [orgId],
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, test_id, status, duration_ms) SELECT 'b'||g, 'x', now() - (g || ' minutes')::interval, $1, $2, 'a', 'checkout', CASE WHEN g = 1 THEN 'failed' ELSE 'passed' END, 200 + g FROM generate_series(1, 20) g`,
      [checkId, agent],
    );
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 't', $2, 'admin', 'x')`,
      [orgId, sha256('cs_boards')],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('lists boards, offers new ones, and is in the menu', async () => {
    const page = (await get('/boards')).body;
    assert.match(page, /No boards yet/);
    assert.match(page, /Start with the basics/);
    assertHas(page, '[href="/boards"]');
    assert.equal((await get('/boards', VIEWER)).statusCode, 200);
  });
  it('creates a starter board and draws every widget with real numbers', async () => {
    const r = await post('/boards', { name: 'Overview', start: 'starter' });
    assert.equal(r.statusCode, 302, r.body);
    const id = await boardId('Overview');
    assert.equal(r.headers.location, `/boards/${id}`);
    const page = (await get(`/boards/${id}`)).body;
    assertHas(page, 'h3', 'Availability');
    assert.match(page, /95%|95\.\d+%/);
    assertHas(page, 'h3', 'Failed runs');
    assertHas(page, 'h3', 'Alerts');
    assert.match(page, /Nothing is firing/);
    assertHas(page, 'h3', 'Checks');
    assert.match(page, /Checkout/);
    assertHas(page, '.bw.w2');
    assert.match(page, /Last 24 hours/);
    assert.equal((await get(`/boards/${id}?range=7d`)).body.includes('Last 7 days'), true);
    assert.match((await get(`/boards/${id}?refresh=60`)).body, /location\.reload\(\)\},60000\)/);
    assert.ok(
      !/location\.reload/.test((await get(`/boards/${id}?refresh=1`)).body),
      'only the offered refresh rates',
    );
  });
  it('builds a board in the editor from aligned fields, and shows a chart, a note and an SLO', async () => {
    await ctx.db.query(
      `INSERT INTO slos (org_id, name, objective, window_days, check_id) VALUES ($1, 'Checkout SLO', 99, 30, $2)`,
      [orgId, checkId],
    );
    const sloId = (await ctx.db.query('SELECT id FROM slos')).rows[0].id;
    const r = await post('/boards', {
      name: 'Mine',
      w_type: ['chart', 'text', 'slo', 'stat'],
      w_title: ['Speed', 'Notes', 'Target', 'p95'],
      w_w: ['3', '1', '1', '1'],
      w_check: ['', '', '', checkId],
      w_check2: [checkId, '', '', ''],
      w_group: ['', '', '', ''],
      w_tag: ['', '', '', ''],
      w_smetric: ['availability', 'availability', 'availability', 'p95'],
      w_cmetric: ['total', 'total', 'total', 'total'],
      w_range: ['board', 'board', 'board', 'board'],
      w_slo: ['', '', sloId, ''],
      w_text: ['', 'Runbook <b>here</b>', '', ''],
    });
    assert.equal(r.statusCode, 302, r.body);
    const page = (await get(`/boards/${await boardId('Mine')}`)).body;
    assertHas(page, '.ichart[data-spec]');
    assert.match(page, /Checkout · Transaction time/);
    assert.match(page, /Runbook &lt;b&gt;here&lt;\/b&gt;/);
    assert.ok(!/Runbook <b>here/.test(page));
    assert.match(page, /Checkout SLO · /);
    assert.match(page, /99% over 30 days/);
    assertHas(page, 'h3', 'p95');
    assert.match(page, /last 24 hours/);
    const spec = JSON.parse(
      /data-spec="([^"]*)"/
        .exec(page)![1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&'),
    );
    assert.equal(spec.unit, 'ms');
    assert.ok(spec.series[0].points.length >= 19);
  });
  it('shows the editor with the widgets in place, saves changes, and keeps the board when the input is wrong', async () => {
    const id = await boardId('Mine');
    const ed = (await get(`/boards/${id}/edit`)).body;
    assertHas(ed, '[name="w_type"]');
    assertHas(ed, '[data-add="chart"]');
    assert.match(ed, /boards\.js/);
    assertHas(ed, 'template[id="wtpl"]');
    assert.equal((ed.match(/data-card/g) ?? []).length, 4 + 1 /* the template */);
    const bad = await post(`/boards/${id}`, {
      name: 'Mine',
      w_type: ['chart'],
      w_title: [''],
      w_w: ['1'],
      w_check: [''],
      w_check2: [''],
      w_group: [''],
      w_tag: [''],
      w_smetric: ['availability'],
      w_cmetric: ['total'],
      w_range: ['board'],
      w_slo: [''],
      w_text: [''],
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /choose the check to draw/);
    assert.equal(
      (
        await ctx.db.query(
          'SELECT jsonb_array_length(widgets)::int AS n FROM boards WHERE id = $1',
          [id],
        )
      ).rows[0].n,
      4,
      'nothing was lost',
    );
    const ok = await post(`/boards/${id}`, {
      name: 'Mine renamed',
      w_type: ['alerts'],
      w_title: ['Alerts'],
      w_w: ['2'],
      w_check: [''],
      w_check2: [''],
      w_group: [''],
      w_tag: [''],
      w_smetric: ['availability'],
      w_cmetric: ['total'],
      w_range: ['board'],
      w_slo: [''],
      w_text: [''],
    });
    assert.equal(ok.statusCode, 302);
    assert.equal(
      (
        await ctx.db.query(
          'SELECT name, jsonb_array_length(widgets)::int AS n FROM boards WHERE id = $1',
          [id],
        )
      ).rows[0].n,
      1,
    );
    assert.equal(
      (await post('/boards', { name: 'Mine renamed', start: 'blank' })).statusCode,
      409,
      'names are unique',
    );
  });
  it('refuses to a viewer what needs checks.edit, and lets them look', async () => {
    const id = await boardId('Overview');
    assert.equal(
      (await post('/boards', { name: 'Sneaky', start: 'blank' }, VIEWER)).statusCode,
      403,
    );
    assert.equal((await get(`/boards/${id}/edit`, VIEWER)).statusCode, 403);
    assert.equal((await post(`/boards/${id}/delete`, {}, VIEWER)).statusCode, 403);
    const view = await get(`/boards/${id}`, VIEWER);
    assert.equal(view.statusCode, 200);
    assert.ok(!/\/boards\/[^"]+\/edit/.test(view.body), 'no Edit button for them');
  });
  it('is arranged in place: order and widths saved, nothing else changed', async () => {
    const id = await boardId('Overview');
    const before = (await ctx.db.query('SELECT widgets FROM boards WHERE id = $1', [id])).rows[0]
      .widgets as Array<{ type: string; title: string; w: number }>;
    const view = (await get(`/boards/${id}`)).body;
    assertHas(view, '[data-arrange]');
    assertHas(view, `.board[data-board="${id}"] .bw[data-i="0"]`);
    assert.match(view, /boardarrange\.js/);
    const viewer = (await get(`/boards/${id}`, VIEWER)).body;
    assert.ok(!/data-arrange/.test(viewer), 'no Arrange for a viewer');
    const n = before.length;
    const order = [...before.keys()].reverse();
    const r = await post(`/boards/${id}/layout`, {
      layout: order.map((i, k) => `${i}:${k === 0 ? 3 : before[i]!.w}`).join(','),
    });
    assert.equal(r.statusCode, 200, r.body);
    const after = (await ctx.db.query('SELECT widgets FROM boards WHERE id = $1', [id])).rows[0]
      .widgets as typeof before;
    assert.deepEqual(
      after.map((w) => w.title),
      order.map((i) => before[i]!.title),
    );
    assert.equal(after[0]!.w, 3);
    assert.deepEqual({ ...after[0], w: 0 }, { ...before[n - 1], w: 0 }, 'only the width changed');
    // a layout for a board that changed meanwhile, or nonsense, is refused and changes nothing
    for (const layout of [
      '0:1',
      `${order.map((i) => `${i}:1`).join(',')},99:1`,
      order.map((i) => `${i}:4`).join(','),
      order.map(() => '0:1').join(','),
    ]) {
      const bad = await post(`/boards/${id}/layout`, { layout });
      assert.equal(bad.statusCode, 409, layout);
      assert.match(bad.body, /changed since this page was opened/);
    }
    assert.equal((await post(`/boards/${id}/layout`, { layout: '0:1' }, VIEWER)).statusCode, 403);
    // put it back for the tests that follow
    const back = after.map((w) =>
      before.findIndex((b) => b.title === w.title && b.type === w.type),
    );
    await post(`/boards/${id}/layout`, {
      layout: before.map((b) => `${back.indexOf(before.indexOf(b))}:${b.w}`).join(','),
    });
  });
  it('keeps each team’s boards to itself', async () => {
    const other = (
      await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other', 'Other') RETURNING id`)
    ).rows[0].id;
    const theirs = (
      await ctx.db.query(`INSERT INTO boards (org_id, name) VALUES ($1, 'Theirs') RETURNING id`, [
        other,
      ])
    ).rows[0].id;
    assert.equal((await get(`/boards/${theirs}`)).statusCode, 404);
    assert.ok(!/Theirs/.test((await get('/boards')).body));
    assert.equal((await post(`/boards/${theirs}/delete`, {})).statusCode, 302);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM boards WHERE id = $1', [theirs])).rows[0]
        .n,
      1,
      'not deleted',
    );
    assert.equal((await api('GET', `/boards/${theirs}`)).statusCode, 404);
    assert.equal((await api('DELETE', `/boards/${theirs}`)).statusCode, 404);
  });
  it('is kept as code through the API', async () => {
    const c = await api('POST', '/boards', {
      name: 'As code',
      widgets: [
        { type: 'stat', title: 'Up', metric: 'availability', check: 'checkout' },
        { type: 'chart', check: 'search', metric: 'total', w: 2 },
      ],
    });
    assert.equal(c.statusCode, 201, c.body);
    const g = (await api('GET', `/boards/${c.json().id}`)).json();
    assert.equal(g.widgets.length, 2);
    assert.equal(g.widgets[0].check, checkId);
    assert.equal(
      (await api('PUT', `/boards/${c.json().id}`, { name: 'As code', widgets: [] })).statusCode,
      200,
    );
    assert.equal((await api('GET', `/boards/${c.json().id}`)).json().widgets.length, 0);
    assert.match(
      (await api('POST', '/boards', { name: 'bad', widgets: [{ type: 'chart' }] })).json().error,
      /choose the check/,
    );
    assert.equal((await api('POST', '/boards', { name: 'As code', widgets: [] })).statusCode, 409);
    assert.ok(
      (await api('GET', '/boards'))
        .json()
        .boards.some((b: { name: string }) => b.name === 'As code'),
    );
    assert.equal((await api('DELETE', `/boards/${c.json().id}`)).statusCode, 204);
  });
  it('is in the audit log', async () => {
    await new Promise((r) => setTimeout(r, 300));
    const rows = (
      await ctx.db.query(
        `SELECT action, resource_type FROM audit_log WHERE action LIKE 'board.%' ORDER BY id`,
      )
    ).rows.map((r) => r.action);
    for (const a of ['board.create', 'board.update', 'board.delete'])
      assert.ok(rows.includes(a), `${a} in ${rows.join()}`);
  });
  it('deletes a board', async () => {
    const id = await boardId('Overview');
    assert.equal((await post(`/boards/${id}/delete`, {})).statusCode, 302);
    assert.equal(await boardId('Overview'), undefined);
  });
});
