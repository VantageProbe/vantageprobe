import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, basic, enc, form, makeApp, type TestCtx } from './helpers';
import { assertHas, assertText, select, visibleText } from './dom';

describe('real-user monitoring pages', () => {
  let ctx: TestCtx;
  let org = '';
  let id = '';
  let key = '';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });
  const post = (url: string, body: Record<string, string> = {}, headers = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...headers, ...form }, payload: enc(body) });

  before(async () => {
    ctx = await makeApp();
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('shows an empty state and adds a site with a key and its allowed sites', async () => {
    const empty = await get('/real-users');
    assert.equal(empty.statusCode, 200);
    assert.match(empty.body, /No sites yet/);
    assert.match(empty.body, /Real users/);
    const r = await post('/real-users/new', {
      name: 'Shop',
      origins: 'https://Shop.example.com/\n*.cdn.example.com',
    });
    assert.equal(r.statusCode, 302);
    id = String(r.headers.location).split('/')[2].split('?')[0];
    const s = (await q('SELECT name, key, origins, enabled FROM rum_sites WHERE id = $1', [id]))
      .rows[0];
    key = s.key;
    assert.deepEqual(
      [s.name, s.origins, s.enabled],
      ['Shop', ['shop.example.com', '*.cdn.example.com'], true],
    );
    assert.ok(key.length >= 20);
    const page = await get(`/real-users/${id}`);
    assert.match(page.body, /No reports in this period yet/);
    assert.ok(page.body.includes(`data-key=&quot;${key}&quot;`), 'the snippet carries the key');
    assert.match(page.body, /src=&quot;http:\/\/[^&]+\/rum\.js&quot;/);
  });

  it('refuses a duplicate name, a bad host and an empty list, and keeps what was typed', async () => {
    const dup = await post('/real-users/new', { name: 'shop', origins: 'a.example.com' });
    assert.equal(dup.statusCode, 400);
    assert.match(dup.body, /already exists/);
    const bad = await post('/real-users/new', { name: 'Other', origins: 'not a host!' });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /is not a host name/);
    assert.match(bad.body, /not a host!/);
    assert.equal((await post('/real-users/new', { name: 'Other', origins: ' ' })).statusCode, 400);
    assert.equal(
      (await post('/real-users/new', { name: '', origins: 'a.example.com' })).statusCode,
      400,
    );
    assert.equal((await q('SELECT count(*)::int AS n FROM rum_sites')).rows[0].n, 1);
  });

  it('shows the 75th percentile and how visits were rated, by page and device, beside the browser checks', async () => {
    // 100 visits: LCP from 1,000 to 5,950 ms (the 75th percentile is 4,712 ms: poor), CLS 0.05 on every one
    await q(
      `INSERT INTO rum_views (site_id, org_id, page, device, lcp_ms, cls, inp_ms) SELECT $1, $2, CASE WHEN i % 4 = 0 THEN '/cart' ELSE '/' END, CASE WHEN i % 5 = 0 THEN 'mobile' ELSE 'desktop' END, 1000 + i * 50, 0.05, 150
      FROM generate_series(0, 99) i`,
      [id, org],
    );
    const mk = await post('/checks', {
      name: 'Shop browser',
      type: 'browser',
      target: 'https://shop.example.com/',
      interval_seconds: '60',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
      cfg_spec: 'a.spec.ts',
    });
    assert.equal(mk.statusCode, 302);
    const cid = (await q(`SELECT id FROM checks WHERE name = 'Shop browser'`)).rows[0].id;
    for (const lcp of [1200, 1800, 2400])
      await q(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status, extra) VALUES ($1,$1,now(),$2,$3,'x','passed',$4)`,
        [
          `job-${9100 + lcp}`,
          cid,
          org,
          JSON.stringify({ data: { vitals: { lcp_ms: lcp, cls: 0.01 } } }),
        ],
      );
    const p = (await get(`/real-users/${id}`)).body;
    assertHas(p, '.kpi .v', /^100$/, 'visits reported');
    assert.match(p, /4\.71 s/, 'LCP 75th percentile');
    assertHas(p, '[title="poor"]', '4.71 s');
    assert.match(p, /0\.050/, 'CLS');
    assertHas(p, '[title="good"]', '0.050');
    assertText(p, '/cart 25');
    assertText((await get(`/real-users/${id}?by=device`)).body, 'mobile 20');
    assertHas(p, '[title="good"]', '1.80 s', "the browser checks' median LCP sits beside it");
    assert.match(
      visibleText(p),
      /Browser checks, median \(3 runs\)/,
      'three synthetic runs compared',
    );
    assert.ok(
      select(p, '.dist').length > 0 || visibleText(p).includes('no reports'),
      'the distribution, or a note that there are no reports',
    );
    const week = await get(`/real-users/${id}?range=7d`);
    assert.equal(week.statusCode, 200);
    assert.equal(
      (await get(`/real-users/${id}?range=forever`)).statusCode,
      200,
      'an unknown range falls back to the default',
    );
    assertHas((await get('/real-users')).body, 'a b', /^Shop$/);
  });

  it('splits visits by browser and system, shows the trend, the load time and the script errors', async () => {
    await q(
      `INSERT INTO rum_views (site_id, org_id, page, device, lcp_ms, load_ms, browser, os, errors) SELECT $1, $2, '/', 'desktop', 1500, 2000, CASE WHEN i % 2 = 0 THEN 'Chrome' ELSE 'Safari' END, CASE WHEN i % 2 = 0 THEN 'Windows' ELSE 'macOS' END, CASE WHEN i < 5 THEN 1 ELSE 0 END FROM generate_series(0, 19) i`,
      [id, org],
    );
    await q(
      `INSERT INTO rum_errors (site_id, org_id, page, browser, message) SELECT $1, $2, '/', 'Safari', 'TypeError: cart is null' FROM generate_series(1, 4)`,
      [id, org],
    );
    const b = (await get(`/real-users/${id}?by=browser`)).body;
    assertHas(b, '.seg a.on', 'Browser');
    assertText(b, 'Chrome');
    assertText(b, 'Safari');
    assertHas(b, 'svg.rumtrend');
    assertHas(b, '.kpi .l', /visits with a script error/);
    assertHas(b, '.kpi .l', /page load/);
    assertHas(b, 'td.mono', 'TypeError: cart is null');
    assertText((await get(`/real-users/${id}?by=os`)).body, 'macOS');
    assert.equal(
      (await get(`/real-users/${id}?by=nonsense`)).statusCode,
      200,
      'an unknown split shows pages',
    );
  });

  it('edits the allowed sites, stops accepting reports, and replaces the key so the old one stops working', async () => {
    assert.equal(
      (await post(`/real-users/${id}/origins`, { origins: 'shop.example.com\nwww.example.com' }))
        .statusCode,
      302,
    );
    assert.deepEqual(
      (await q('SELECT origins FROM rum_sites WHERE id = $1', [id])).rows[0].origins,
      ['shop.example.com', 'www.example.com'],
    );
    const bad = await post(`/real-users/${id}/origins`, { origins: '' });
    assert.match(String(bad.headers.location), /List%20at%20least%20one/);
    const beacon = (k: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/rum/v1',
        headers: { origin: 'https://www.example.com', 'content-type': 'text/plain' },
        payload: JSON.stringify({ k, u: '/new-page', lcp: 900 }),
      });
    const count = async (page: string) => {
      await new Promise((r) => setTimeout(r, 1300));
      return (await q('SELECT count(*)::int AS n FROM rum_views WHERE page = $1', [page])).rows[0]
        .n;
    };
    await beacon(key);
    assert.equal(await count('/new-page'), 1, 'the new origin is accepted at once');
    await post(`/real-users/${id}/disable`);
    await beacon(key);
    assert.equal(await count('/new-page'), 1, 'disabled: ignored');
    await post(`/real-users/${id}/enable`);
    await post(`/real-users/${id}/rotate`);
    const fresh = (await q('SELECT key FROM rum_sites WHERE id = $1', [id])).rows[0].key;
    assert.notEqual(fresh, key);
    await beacon(key);
    assert.equal(await count('/new-page'), 1, 'the old key no longer works');
    await beacon(fresh);
    assert.equal(await count('/new-page'), 2, 'the new one does');
  });

  it('lets a viewer look but not change, and keeps another team out', async () => {
    const viewer = basic('viewer', 'viewerpass1');
    assert.equal((await get('/real-users', viewer)).statusCode, 200);
    assert.equal((await get(`/real-users/${id}`, viewer)).statusCode, 200);
    for (const [url, body] of [
      ['/real-users/new', { name: 'X', origins: 'x.example.com' }],
      [`/real-users/${id}/rotate`, {}],
      [`/real-users/${id}/delete`, {}],
      [`/real-users/${id}/origins`, { origins: 'x.example.com' }],
    ] as [string, Record<string, string>][])
      assert.equal((await post(url, body, viewer)).statusCode, 403, url);
    assert.doesNotMatch((await get(`/real-users/${id}`, viewer)).body, /Make a new key/);
    const other = (await q(`INSERT INTO orgs (slug, name) VALUES ('other','Other') RETURNING id`))
      .rows[0].id;
    const foreign = (
      await q(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1,'Theirs','k-theirs-0123456789ab',ARRAY['t.example.com']) RETURNING id`,
        [other],
      )
    ).rows[0].id;
    assert.equal((await get(`/real-users/${foreign}`)).statusCode, 404);
    assert.equal((await post(`/real-users/${foreign}/delete`)).statusCode, 404);
    assert.doesNotMatch((await get('/real-users')).body, /Theirs/);
  });

  it('deletes a site with everything it reported', async () => {
    const r = await post(`/real-users/${id}/delete`);
    assert.equal(r.statusCode, 302);
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM rum_views WHERE site_id = $1', [id])).rows[0].n,
      0,
    );
    assert.equal((await get(`/real-users/${id}`)).statusCode, 404);
  });
});
