import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/auth';
import { ADMIN, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';

describe('workflow pages and saving', () => {
  let ctx: TestCtx;
  let id = '';
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });
  const json = (url: string, payload: unknown, headers = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
      payload: JSON.stringify(payload),
    });
  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Ticket', start: 'ticket' }),
    });
    assert.equal(r.statusCode, 302);
    id = /\/workflows\/([0-9a-f-]{36})\/edit/.exec(String(r.headers.location))![1];
  });
  after(async () => {
    await ctx.close();
  });

  it('lists the workflow and opens its canvas with the graph in the page', async () => {
    assert.match((await get('/workflows')).body, /Ticket/);
    const page = await get(`/workflows/${id}/edit`);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /data-wf=/);
    assert.match(page.body, /Find open ticket/);
    assert.match(page.body, /\/assets\/workflows\.js/);
  });

  it('saves a graph, and says what is wrong with one that cannot run', async () => {
    const row = (await ctx.db.query('SELECT graph FROM workflows WHERE id = $1', [id])).rows[0];
    const ok = await json(`/workflows/${id}`, {
      name: 'Ticket 2',
      graph: row.graph,
      on_state: 'both',
      enabled: true,
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(
      (await ctx.db.query('SELECT name, on_state FROM workflows WHERE id = $1', [id])).rows[0]
        .on_state,
      'both',
    );
    const loop = {
      nodes: [...row.graph.nodes],
      edges: [...row.graph.edges, { from: 'create', to: 'find' }],
    };
    const bad = await json(`/workflows/${id}`, { name: 'x', graph: loop });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /earlier step/);
    assert.equal((await json(`/workflows/${id}`, { name: '', graph: row.graph })).statusCode, 400);
    assert.equal(
      (
        await json(`/workflows/${id}`, {
          name: 'x',
          graph: row.graph,
          rule_id: '00000000-0000-0000-0000-000000000000',
        })
      ).statusCode,
      400,
    );
  });

  it('a test run shows each step with what it would send, and is kept in the history', async () => {
    const r = await json(`/workflows/${id}/test`, {});
    assert.equal(r.statusCode, 200);
    const j = r.json();
    assert.equal(j.status, 'done');
    assert.ok(j.steps.every((s: { status: string }) => ['ok', 'skipped'].includes(s.status)));
    const page = await get(`/workflows/${id}?run=${j.run}`);
    assert.match(page.body, /Test run/);
    assert.match(page.body, /is failing/, 'the body it would have sent');
  });

  it('can be seen but not changed by someone who may only view alerts', async () => {
    assert.equal((await get('/workflows', VIEWER)).statusCode, 200);
    assert.equal((await get(`/workflows/${id}/edit`, VIEWER)).statusCode, 403);
    assert.equal(
      (await json(`/workflows/${id}`, { name: 'x', graph: { nodes: [], edges: [] } }, VIEWER))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/workflows/${id}/delete`,
          headers: { ...VIEWER, ...form },
        })
      ).statusCode,
      403,
    );
  });

  it('deletes with its history', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/workflows/${id}/delete`,
      headers: { ...ADMIN, ...form },
    });
    assert.equal(r.statusCode, 302);
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM workflow_runs')).rows[0].n, 0);
  });
});

describe('workflows through the API', () => {
  let ctx: TestCtx;
  const api = { authorization: 'Bearer cs_wf', 'content-type': 'application/json' };
  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: unknown,
    headers: Record<string, string> = api,
  ) =>
    ctx.app.inject({
      method,
      url: `/api/v1/org${url}`,
      headers: payload === undefined ? { authorization: headers.authorization } : headers,
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });
  const graph = {
    nodes: [
      { id: 'trigger', type: 'trigger', name: 'Alert', config: {} },
      {
        id: 'open',
        type: 'request',
        name: 'Open ticket',
        config: { url: 'https://tickets.test/api', body: '{"t":"{{check}}"}' },
      },
    ],
    edges: [{ from: 'trigger', to: 'open' }],
  };
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'wf', $1, 'admin', 'test')`,
      [sha256('cs_wf')],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('creates, reads, replaces, tests and deletes, and refuses what cannot run', async () => {
    const made = await call('POST', '/workflows', {
      name: 'As code',
      graph,
      on_state: 'both',
      tag: 'prod',
    });
    assert.equal(made.statusCode, 201, made.body);
    const id = made.json().id;
    assert.equal(
      (await call('POST', '/workflows', { name: 'As code', graph })).statusCode,
      409,
      'names are unique',
    );
    assert.equal(
      (
        await call('POST', '/workflows', {
          name: 'Loop',
          graph: { nodes: graph.nodes, edges: [...graph.edges, { from: 'open', to: 'open' }] },
        })
      ).statusCode,
      400,
    );
    const one = (await call('GET', `/workflows/${id}`)).json();
    assert.equal(one.on_state, 'both');
    assert.equal(one.tag, 'prod');
    assert.equal(one.graph.nodes.length, 2);
    const list = (await call('GET', '/workflows')).json().workflows;
    assert.equal(list[0].steps, 1);
    assert.equal(list[0].graph, undefined, 'the list does not carry every graph');
    assert.equal(
      (await call('PUT', `/workflows/${id}`, { name: 'As code', graph, enabled: false }))
        .statusCode,
      200,
    );
    assert.equal((await call('GET', `/workflows/${id}`)).json().enabled, false);
    const t = await call('POST', `/workflows/${id}/test`, {});
    assert.equal(t.json().status, 'done');
    assert.equal((await call('GET', `/workflows/${id}/runs`)).json().runs.length, 1);
    assert.equal((await call('DELETE', `/workflows/${id}`)).statusCode, 204);
    assert.equal((await call('GET', `/workflows/${id}`)).statusCode, 404);
  });

  it('keeps one team’s workflows from another', async () => {
    const made = await call('POST', '/workflows', { name: 'Mine', graph });
    const other = (
      await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other', 'Other') RETURNING id`)
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'o', $2, 'admin', 'test')`,
      [other, sha256('cs_other')],
    );
    const them = { authorization: 'Bearer cs_other', 'content-type': 'application/json' };
    assert.equal(
      (await call('GET', `/workflows/${made.json().id}`, undefined, them)).statusCode,
      404,
    );
    assert.deepEqual((await call('GET', '/workflows', undefined, them)).json().workflows, []);
  });
});
