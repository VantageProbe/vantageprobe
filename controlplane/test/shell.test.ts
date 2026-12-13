import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { assertHas, assertLacks } from './dom';

describe('application shell', () => {
  let ctx: TestCtx;
  let checkId: string;
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Checkout flow',
      slug: 'checkout',
      target: 'https://shop.test/' + 'x'.repeat(300),
    });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/orgs',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Other' }),
    });
    await ctx.db.query(
      `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('theirs','Their private check','http','https://t.test',60,(SELECT id FROM orgs WHERE slug = 'other'))`,
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('feeds the palette and status pill, for the signed-in team only', async () => {
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/ui/search' })).statusCode, 401);
    const r = await get('/ui/search');
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['cache-control']), /no-store/);
    const j = r.json();
    assert.deepEqual(
      j.checks.map((c: { name: string }) => c.name),
      ['Checkout flow'],
    );
    assert.equal(j.checks[0].id, checkId);
    assert.ok(j.checks[0].target.length <= 120, 'long targets are cut');
    assert.equal(j.checksTotal, 1);
    assert.equal(j.firing, 0);
    assert.ok(Array.isArray(j.agents));
    assert.ok(!JSON.stringify(j).includes('Their private check'), 'another team is not in it');
    const other = (await get('/ui/search', { ...ADMIN, cookie: 'cs_org=other' })).json();
    assert.deepEqual(
      other.checks.map((c: { name: string }) => c.name),
      ['Their private check'],
    );
    assert.equal((await get('/ui/search', VIEWER)).statusCode, 200, 'viewers can search too');
  });

  it('has landmarks, a skip link, grouped navigation and the current page marked', async () => {
    const b = (await get('/checks')).body;
    assertHas(b, 'a.skip[href="#main"]');
    assertHas(b, 'main[id="main"]');
    assertHas(b, 'aside.rail[id="rail"][aria-label="Main"]');
    for (const g of ['Monitor', 'Analyze', 'Build', 'Admin'])
      assert.match(b, new RegExp(`<div class="nav-h">${g}</div>`));
    assertHas(b, 'a[href="/checks"].on[aria-current="page"]');
    assertLacks(b, 'a[href="/agents"].on');
    assertHas(b, '[data-org="main"]');
    assert.match(b, /\/assets\/app\.css\?v=/);
    assertHas(b, '[rel="preload"][href="/assets/fonts/geist-latin.woff2"]');
    assertLacks(b, 'a[href="/audit"]');
    assert.match((await get('/settings')).body, /<a href="\/audit"[^>]*>Audit log<\/a>/);
    assert.doesNotMatch(
      (await get('/settings', VIEWER)).body,
      /Audit log/,
      'viewers do not get the audit log tab',
    );
  });

  it('shows a breadcrumb only one level down', async () => {
    assertLacks((await get('/checks')).body, '.crumbs');
    const detail = (await get(`/checks/${checkId}`)).body;
    assertHas(detail, 'nav.crumbs[aria-label="Breadcrumb"]', 'Checks / Checkout flow');
  });

  it('puts the team switcher in a popover that works without scripts', async () => {
    const b = (await get('/')).body;
    assertHas(b, 'details.pop[id="ws"]');
    assertHas(b, 'form[action="/org/switch"] input[name="org"][value="other"]');
  });

  it('gives the sign-in page a main landmark and the shared styles', async () => {
    const b = (await ctx.app.inject({ method: 'GET', url: '/login' })).body;
    assertHas(b, 'main.auth[id="main"]');
    assertHas(b, '[rel="stylesheet"][href^="/assets/app.css"]');
    assertHas(b, '[type="password"]');
  });

  it('pins the status page theme script by hash, so the CSP never blocks it', async () => {
    await ctx.db.query(
      `INSERT INTO status_pages (org_id, slug, title, published) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'pub', 'Public', true)`,
    );
    const r = await ctx.app.inject({ method: 'GET', url: '/status/pub' });
    assert.equal(r.statusCode, 200);
    const script = /<script>([\s\S]*?)<\/script>/.exec(r.body)![1];
    const hash = createHash('sha256').update(script).digest('base64');
    assert.ok(
      String(r.headers['content-security-policy']).includes(`'sha256-${hash}'`),
      'the header hash matches the inline script',
    );
    assert.doesNotMatch(
      String(r.headers['content-security-policy']),
      /unsafe-eval|script-src[^;]*unsafe-inline/,
    );
    assert.equal((r.body.match(/<script/g) ?? []).length, 1, 'only that one script');
  });
});
