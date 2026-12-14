import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { BoardError, readWidgets, widgetQuery } from '../src/boards';
import { sha256 } from '../src/auth';

describe('boards: any measure, the map, agent health and filters for the whole board', () => {
  let ctx: TestCtx;
  let org = '';
  let boardId = '';
  const get = (url: string, h = ADMIN) => ctx.app.inject({ method: 'GET', url, headers: h });
  const post = (url: string, payload: Record<string, string>, h = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...h, ...form }, payload: enc(payload) });
  const api = (method: string, url: string, payload?: unknown) =>
    ctx.app.inject({
      method: method as 'POST',
      url: `/api/v1/org${url}`,
      headers: { authorization: 'Bearer cs_bw' },
      payload: payload as object,
    });

  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', group_name: 'store', tags: 'prod' });
    await addCheckVia(ctx, { name: 'Wiki', slug: 'wiki' });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    const ids = Object.fromEntries(
      (await ctx.db.query(`SELECT slug, id FROM checks`)).rows.map((r) => [r.slug, r.id]),
    );
    const hq = (
      await ctx.db.query(`SELECT id FROM agents WHERE org_id = $1 AND NOT system LIMIT 1`, [org])
    ).rows[0].id;
    await ctx.db.query(
      `UPDATE agents SET lat = 40.7, lon = -74, location_label = 'New York', last_seen = now() WHERE id = $1`,
      [hq],
    );
    const tokyo = (
      await ctx.db.query(
        `INSERT INTO agents (name, token_hash, org_id, site, lat, lon, location_label, last_seen) VALUES ('tokyo-1', $2, $1, 'Tokyo', 35.7, 139.7, 'Tokyo', now() - interval '1 hour') RETURNING id`,
        [org, sha256('syn_tokyo')],
      )
    ).rows[0].id;
    // the shop runs from both agents, the wiki only from hq; tokyo is slow
    let n = 0;
    const run = (check: string, slug: string, agent: string, ms: number, status = 'passed') =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, agent_uuid, status, duration_ms)
         VALUES ($1, $1, now() - make_interval(mins => $2), $3, $4, $5, 'x', $6, $7, $8)`,
        [`bw-${++n}`, n, check, org, slug, agent, status, ms],
      );
    for (let i = 0; i < 10; i++) {
      await run(ids.shop, 'shop', hq, 100);
      await run(ids.shop, 'shop', tokyo, 900, i === 0 ? 'failed' : 'passed');
      await run(ids.wiki, 'wiki', hq, 50);
    }
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'bw', $2, 'admin', 't')`,
      [org, sha256('cs_bw')],
    );
    const made = await api('POST', '/boards', {
      name: 'Network',
      widgets: [
        { type: 'stat', title: 'Runs', metric: 'runs' },
        {
          type: 'query',
          title: 'Slowest site',
          query: '/explore?measure=duration&stat=avg&by=site&range=30d',
          view: 'top',
        },
        {
          type: 'query',
          title: 'Run time',
          query: 'measure=duration&stat=avg&by=agent',
          view: 'chart',
          w: 2,
        },
        { type: 'query', title: 'Failures', query: 'measure=failures', view: 'number' },
        { type: 'map', title: 'Places' },
        { type: 'agents', title: 'Agents' },
        { type: 'status', title: 'Checks' },
      ],
    });
    assert.equal(made.statusCode, 201, made.body);
    boardId = made.json().id;
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps a query to what a widget needs and refuses one Explore would refuse', async () => {
    assert.equal(
      widgetQuery('/explore?measure=net:loss&stat=max&by=site&range=7d&top=3&tag=prod&tag=edge'),
      'measure=net%3Aloss&stat=max&by=site&tag=prod&tag=edge',
    );
    const stored = (await api('GET', `/boards/${boardId}`)).json().widgets[1];
    assert.equal(
      stored.query,
      'measure=duration&stat=avg&by=site',
      'the time comes from the board',
    );
    assert.equal(stored.view, 'top');
    await assert.rejects(
      readWidgets(ctx.db, org, [{ type: 'query', query: 'measure=bogus' }]),
      (e) => e instanceof BoardError && /Widget 1: unknown measure "bogus"/.test(e.message),
    );
    await assert.rejects(
      readWidgets(ctx.db, org, [{ type: 'query', query: 'measure=duration&by=colour' }]),
      (e) => e instanceof BoardError && /can be split by/.test(e.message),
    );
  });

  it('draws every new widget: worst first, lines, one number, the map and agent health', async () => {
    const p = (await get(`/boards/${boardId}?range=24h`)).body;
    // worst first: Tokyo (900 ms) above hq (100 or 50)
    assert.match(p, /Tokyo<\/a><i class="bq-bar"[\s\S]*?900 ms[\s\S]*?hq<\/a>/);
    assert.match(p, /class="ichart"/);
    assert.match(p, /<span class="v">1<\/span><span class="l">Total/, 'one failure in the period');
    assert.match(
      p,
      /href="\/explore\?measure=duration&amp;stat=avg&amp;by=site&amp;range=24h">Open in Explore/,
    );
    assert.match(p, /class="wmap bmap"/);
    assert.match(p, /2 places, <span class="worse">1 with a problem<\/span>/, 'tokyo is offline');
    assert.match(p, /<span class="v">1 of 2<\/span><span class="l">agents online/);
    assert.match(p, /tokyo-1<\/b><\/a> <span class="mut">Tokyo · last seen/);
    assert.match(p, /<select name="site"[^>]*><option value="">Any<\/option>[\s\S]*?Tokyo/);
  });

  it('narrows every widget by the board filters', async () => {
    const p = (await get(`/boards/${boardId}?range=24h&site=Tokyo`)).body;
    assert.match(p, /<span class="v">10<\/span>/, 'runs: only Tokyo’s ten');
    assert.ok(!/<\/span> Wiki<\/a>/.test(p), 'the check list keeps the checks Tokyo runs');
    assert.match(p, /<\/span> Shop<\/a>/);
    assert.match(p, /Only site Tokyo · <a href="\/explore\?[^"]*site=Tokyo/);
    assert.match(p, /<span class="v">1 of 1<\/span>|<span class="v">0 of 1<\/span>/);
    assert.match(p, /<option value="Tokyo" selected>/);
    const g = (await get(`/boards/${boardId}?range=24h&group=store`)).body;
    assert.match(
      g,
      /<span class="v">20<\/span>/,
      'runs of the store group: the shop from two agents',
    );
    const t = (await get(`/boards/${boardId}?range=24h&tag=(no tag)`)).body;
    assert.match(t, /<span class="v">10<\/span>/, 'untagged: the wiki');
    assert.match(t, /href="\/boards\/[^"]+\?range=24h">Clear<\/a>/);
  });

  it('adds a question from Explore to a board, for people who may edit boards', async () => {
    const page = (await get('/explore?measure=net:loss&stat=max&by=agent&range=7d')).body;
    assert.match(page, /<form method="post" action="\/boards\/add"/);
    assert.match(page, /<option value="[^"]+">Network<\/option>/);
    assert.ok(
      !/action="\/boards\/add"/.test((await get('/explore', VIEWER)).body),
      'a viewer cannot',
    );
    const r = await post('/boards/add', {
      board: boardId,
      query: 'measure=net:loss&stat=max&by=agent',
      view: 'top',
    });
    assert.equal(r.statusCode, 302);
    const w = (await api('GET', `/boards/${boardId}`)).json().widgets;
    assert.equal(w.length, 8);
    assert.deepEqual(
      { type: w[7].type, query: w[7].query, view: w[7].view },
      { type: 'query', query: 'measure=net%3Aloss&stat=max&by=agent', view: 'top' },
    );
    assert.equal(
      (await post('/boards/add', { board: boardId, query: 'measure=nope' })).statusCode,
      400,
    );
    assert.equal(
      (await post('/boards/add', { board: boardId, query: 'measure=runs' }, VIEWER)).statusCode,
      403,
    );
  });

  it('narrows visitors by website and devices by group, and says which widgets a filter does not reach', async () => {
    const site = (
      await ctx.db.query(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Shop site', 'k-bw-0123456789abcdef', '{shop.example.com}'), ($1, 'Docs site', 'k-bw-1123456789abcdef', '{docs.example.com}') RETURNING id, name`,
        [org],
      )
    ).rows;
    for (const s of site)
      for (let i = 0; i < (s.name === 'Shop site' ? 3 : 5); i++)
        await ctx.db.query(
          `INSERT INTO rum_views (site_id, org_id, page, device, lcp_ms) VALUES ($1, $2, '/', 'desktop', 1000)`,
          [s.id, org],
        );
    const made = await api('POST', '/boards', {
      name: 'Visitors',
      widgets: [
        { type: 'query', title: 'Visits', query: 'measure=rum:views', view: 'number' },
        { type: 'query', title: 'Runs', query: 'measure=runs', view: 'number' },
      ],
    });
    const id = made.json().id;
    const all = (await get(`/boards/${id}?range=24h`)).body;
    assert.match(all, /<select name="website"[^>]*>[\s\S]*?Docs site/);
    assert.ok(!/name="devices"/.test(all), 'no device group to pick, so no select');
    const shop = (await get(`/boards/${id}?range=24h&website=Shop%20site`)).body;
    assert.match(shop, /<span class="v">3<\/span>/, 'the shop’s three visits');
    assert.match(shop, /Only website Shop site · <a href="\/explore\?[^"]*site=Shop(\+|%20)site/);
    assert.match(shop, /Not narrowed by website/, 'runs have no website');
    assert.match(shop, /Website narrows the real-user widgets\. Other widgets show everything\./);
    const tokyo = (await get(`/boards/${id}?range=24h&site=Tokyo`)).body;
    assert.match(
      tokyo,
      /<span class="v">8<\/span>/,
      'all eight visits: visitors have no agent site',
    );
    assert.match(tokyo, /Not narrowed by site/);
  });

  it('the agents widget lists the first eight offline and links to the rest', async () => {
    for (let i = 0; i < 10; i++)
      await ctx.db.query(
        `INSERT INTO agents (name, token_hash, org_id, last_seen) VALUES ($2, $3, $1, now() - interval '1 day')`,
        [org, `gone-${i}`, sha256(`syn_gone_${i}`)],
      );
    const p = (await get(`/boards/${boardId}`)).body;
    assert.match(p, /<span class="v">1 of 12<\/span>/);
    // eleven offline (tokyo and the ten), eight listed
    assert.match(p, /<a href="\/agents\?f=offline">and 3 more offline<\/a>/);
  });
});
