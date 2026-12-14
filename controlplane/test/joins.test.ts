import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { hostOf } from '../src/beyond';

describe('joining the sources: networks, real visitors and devices beside a check', () => {
  let ctx: TestCtx;
  let org = '';
  let siteId = '';
  const ids: Record<string, string> = {};
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });

  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Shop cart',
      slug: 'cart',
      target: 'https://shop.example.com/cart',
    });
    await addCheckVia(ctx, { name: 'Intranet', slug: 'intra', target: 'https://intra.corp.test/' });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    for (const r of (await ctx.db.query(`SELECT slug, id FROM checks`)).rows) ids[r.slug] = r.id;
    const agent = (
      await ctx.db.query(`SELECT id FROM agents WHERE org_id = $1 AND NOT system LIMIT 1`, [org])
    ).rows[0].id;
    // ten runs of the cart through AS 64500, loss starting there on three of them
    for (let i = 0; i < 10; i++) {
      const uid = `jn-${i}`;
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, agent_uuid, status, duration_ms, problem_hop)
         VALUES ($1, $2, now() - make_interval(mins => $8), $3, $4, 'cart', 'x', $5, $6, 400, $7)`,
        [uid, i + 1, ids.cart, org, agent, i < 2 ? 'failed' : 'passed', i < 3 ? 2 : null, i + 1],
      );
      await ctx.db.query(
        `INSERT INTO hops (run_uid, hop, ip, loss_pct, avg_ms, asn, org, org_id, ts) VALUES ($1, 1, '10.0.0.1', 0, 1, NULL, NULL, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1)), ($1, 2, '198.51.100.1', $2, 30, 64500, 'Example Transit', (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [uid, i < 3 ? 40 : 0],
      );
    }
    siteId = (
      await ctx.db.query(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Shop', 'k-joins-0123456789ab', ARRAY['*.example.com']) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    for (const lcp of [1000, 2000, 3000, 4000])
      await ctx.db.query(
        `INSERT INTO rum_views (site_id, org_id, page, device, lcp_ms, ttfb_ms) VALUES ($1, $2, '/cart', 'desktop', $3, 200)`,
        [siteId, org, lcp],
      );
    const laptop = (
      await ctx.db.query(
        `INSERT INTO endpoints (org_id, hostname, token_hash, asn, isp) VALUES ($1, 'laptop-1', 'h-joins', 64500, 'Example Transit') RETURNING id`,
        [org],
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO endpoint_apps (org_id, domain, label) VALUES ($1, '*.corp.test', 'Corp')`,
      [org],
    );
    await ctx.db.query(
      `INSERT INTO endpoint_app_minutes (endpoint_id, org_id, domain, ts, requests, errors, total_p50) VALUES ($1, $2, 'intra.corp.test', now() - interval '5 minutes', 20, 2, 250)`,
      [laptop, org],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('reads the host of a target', () => {
    assert.equal(hostOf('https://Shop.Example.com:8443/cart'), 'shop.example.com');
    assert.equal(hostOf('intra.corp.test/x'), 'intra.corp.test');
  });

  it('lists the networks the checks cross, and what each one did', async () => {
    const list = await get('/networks');
    assert.equal(list.statusCode, 200, list.body);
    assert.match(list.body, /href="\/networks\/64500\?range=24h"/);
    assert.match(list.body, /Example Transit/);
    const one = await get('/networks/AS64500?range=7d');
    assert.equal(one.statusCode, 200, one.body);
    assert.match(one.body, new RegExp(`href="/checks/${ids.cart}#network"`));
    // a row for the cart: 10 runs, 2 failed, loss starting here on 3
    assert.match(
      one.body,
      /Shop cart<\/b><\/a><\/td><td[^>]*>[^<]*<\/td><td class="n">10<\/td><td class="n"><span class="worse">2<\/span><\/td><td class="n"><span class="worse">3<\/span>/,
    );
    // the employee device on that network
    assert.match(one.body, /Employee devices on it<\/span><a[^>]*>1<\/a>/);
    assert.equal((await get('/networks/nope')).statusCode, 404);
  });

  it('shows real visitors beside the check that watches the same page', async () => {
    const r = await get(`/checks/${ids.cart}`);
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Beyond your agents/);
    assert.match(r.body, /Real visitors to <span class="mono">\/cart<\/span>/);
    // the 75th percentile of 1, 2, 3 and 4 seconds
    assert.match(r.body, /3\.25 ?s/);
  });

  it('shows employees’ traffic to the host a check watches, through a wildcard app', async () => {
    const r = await get(`/checks/${ids.intra}`);
    assert.match(r.body, /Beyond your agents/);
    assert.match(r.body, /Corp/);
    assert.doesNotMatch(r.body, /Real visitors/);
    const apps = await get('/endpoints/apps');
    assert.match(apps.body, new RegExp(`Checked by <a href="/checks/${ids.intra}">Intranet</a>`));
  });

  it('lists the checks of a real-users site on its page', async () => {
    const r = await get(`/real-users/${siteId}`);
    assert.equal(r.statusCode, 200);
    assert.match(
      r.body,
      new RegExp(`Checks of this site: <a href="/checks/${ids.cart}">Shop cart</a>`),
    );
  });

  it('sets a browser check’s 75th percentile beside the visitors’, with its median', async () => {
    await ctx.db.query(`UPDATE checks SET type = 'browser' WHERE id = $1`, [ids.cart]);
    // the passing runs (8 of them) had LCPs of 1 to 8 seconds: 75th percentile 6.25 s, median 4.5 s
    await ctx.db.query(
      `UPDATE runs SET extra = jsonb_build_object('data', jsonb_build_object('vitals', jsonb_build_object('lcp_ms', 1000 * (run_id::int - 2), 'ttfb_ms', 100)))
        WHERE check_id = $1 AND status = 'passed'`,
      [ids.cart],
    );
    const r = await get(`/checks/${ids.cart}`);
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /This check, 75th percentile<\/th><th class="n">This check, median/);
    assert.match(
      r.body,
      /Largest Contentful Paint<\/td><td class="n">3\.25 ?s<\/td><td class="n">6\.25 ?s<\/td><td class="n mut">4\.50? ?s<\/td>/,
    );
  });
});
