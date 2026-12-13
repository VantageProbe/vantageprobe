import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, makeApp, type TestCtx } from './helpers';
import { networkIncidents } from '../src/insights';
import { incidentHref } from '../src/rootcause';

describe('sample data from the Checks page', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const count = async (sql: string) => Number((await ctx.db.query(sql)).rows[0].n);

  it('offers sample data to the admin of a team with nothing of its own, and only to them', async () => {
    const page = (await ctx.app.inject({ url: '/checks', headers: ADMIN })).body;
    assert.match(page, /Load sample data/);
    assert.doesNotMatch(
      (await ctx.app.inject({ url: '/checks', headers: VIEWER })).body,
      /Load sample data/,
    );
    const refused = await ctx.app.inject({ method: 'POST', url: '/sample-data', headers: VIEWER });
    assert.equal(refused.statusCode, 403);
  });

  let ownAgents = 0;
  it(
    'loads it and lands on incidents that say why they happened',
    { timeout: 120_000 },
    async () => {
      ownAgents = await count(`SELECT count(*) AS n FROM agents`);
      const r = await ctx.app.inject({ method: 'POST', url: '/sample-data', headers: ADMIN });
      assert.equal(r.statusCode, 302);
      assert.equal(r.headers.location, '/insights?hours=72');
      const insights = (await ctx.app.inject({ url: '/insights?hours=72', headers: ADMIN })).body;
      assert.match(insights, /Pricing API \(demo\)/);
      assert.match(insights, /Almost certainly/);
      // the pricing outage's own page names the deploy recorded minutes before it
      const org = (await ctx.db.query(`SELECT default_org() AS id`)).rows[0].id;
      const pricing = (await networkIncidents(ctx.db, org, 72)).find(
        (i) => i.check === 'Pricing API (demo)',
      )!;
      const why = (await ctx.app.inject({ url: incidentHref(pricing), headers: ADMIN })).body;
      assert.match(why, /pricing-api v2\.14\.0 to production/);
      assert.match(why, /devices that test the same host fail too/);
      assert.match(insights, /BGP origin/);
      const checks = (await ctx.app.inject({ url: '/checks', headers: ADMIN })).body;
      assert.match(checks, /Remove sample data/);
      assert.doesNotMatch(checks, /Load sample data/);
      // the browser check's test comes with it, so the check does not warn that it is missing
      const shop = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'shop-checkout'`))
        .rows[0].id;
      const page = (await ctx.app.inject({ url: `/checks/${shop}`, headers: ADMIN })).body;
      assert.doesNotMatch(page, /not defined yet/i);
      // real visitors and the demo laptops' traffic to the shop show beside the checks that watch it
      assert.match(page, /Beyond your agents/);
      assert.match(page, /Real visitors to/);
      assert.match(page, /Employees using Shop \(demo\)/);
      // the check's own web vitals beside the visitors', in their real ranges
      const v = (
        await ctx.db.query(
          `SELECT max((extra #>> '{data,vitals,cls}')::float8) AS cls, min((extra #>> '{data,vitals,lcp_ms}')::float8) AS lcp
             FROM runs WHERE check_id = $1 AND status = 'passed'`,
          [shop],
        )
      ).rows[0];
      assert.ok(v.cls > 0 && v.cls < 0.25, `CLS ${v.cls}`);
      assert.ok(v.lcp > 500, `LCP ${v.lcp}`);
      assert.doesNotMatch(
        page,
        /This check, 75th percentile<\/th><th class="n">This check, median<\/th><\/tr><\/thead><tbody>\s*<tr><td>Largest Contentful Paint<\/td><td class="n">[^<]*<\/td><td class="n">–/,
      );
      const apps = (await ctx.app.inject({ url: '/endpoints/apps', headers: ADMIN })).body;
      assert.match(apps, /Checked by <a href="\/checks\/[^"]+">Shop checkout \(demo\)/);
      const board = (
        await ctx.db.query(`SELECT id FROM boards WHERE name = 'Service overview (demo)'`)
      ).rows[0];
      assert.ok(board, 'a dashboard to open');
      const bp = await ctx.app.inject({ url: `/boards/${board.id}`, headers: ADMIN });
      assert.equal(bp.statusCode, 200);
      assert.match(bp.body, /Slowest pages for visitors/);
      assert.doesNotMatch(bp.body, /Could not load this widget/);
      const tests = (await ctx.app.inject({ url: '/tests', headers: ADMIN })).body;
      assert.match(tests, /checkout-flow\.spec\.ts/);
    },
  );

  it('removes all of it and nothing else', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: '/sample-data/remove', headers: ADMIN });
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /Sample%20data%20removed/);
    assert.equal(await count(`SELECT count(*) AS n FROM checks WHERE name LIKE '%(demo)'`), 0);
    assert.equal(await count(`SELECT count(*) AS n FROM agents WHERE hostname LIKE 'demo-%'`), 0);
    assert.equal(
      await count(`SELECT count(*) AS n FROM endpoints WHERE hostname LIKE 'demo-%'`),
      0,
    );
    assert.equal(await count(`SELECT count(*) AS n FROM orgs WHERE slug = 'partner-portal'`), 0);
    assert.equal(await count(`SELECT count(*) AS n FROM rum_sites WHERE name = 'Shop (demo)'`), 0);
    assert.equal(
      await count(`SELECT count(*) AS n FROM endpoint_apps WHERE created_by = 'demo'`),
      0,
    );
    assert.equal(await count(`SELECT count(*) AS n FROM endpoint_app_minutes`), 0);
    assert.equal(await count(`SELECT count(*) AS n FROM boards WHERE created_by = 'demo'`), 0);
    assert.equal(await count(`SELECT count(*) AS n FROM runs WHERE check_id IS NULL`), 0);
    assert.equal(await count(`SELECT count(*) AS n FROM change_events`), 0);
    assert.doesNotMatch(
      (await ctx.app.inject({ url: '/tests', headers: ADMIN })).body,
      /checkout-flow\.spec\.ts/,
      'and its test goes too',
    );
    assert.equal(
      await count(`SELECT count(*) AS n FROM agents`),
      ownAgents,
      'the real agents stay',
    );
  });

  it('will not mix sample data into a team that has checks of its own', async () => {
    await addCheckVia(ctx, { name: 'Mine', slug: 'mine', target: 'https://example.com/' });
    const r = await ctx.app.inject({ method: 'POST', url: '/sample-data', headers: ADMIN });
    assert.match(String(r.headers.location), /err=/);
    assert.equal(await count(`SELECT count(*) AS n FROM checks WHERE name LIKE '%(demo)'`), 0);
    assert.doesNotMatch(
      (await ctx.app.inject({ url: '/checks', headers: ADMIN })).body,
      /sample data/i,
    );
  });
});
