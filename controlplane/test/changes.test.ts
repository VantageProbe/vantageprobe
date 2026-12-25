import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  addCheckVia,
  enc,
  form,
  lookAtRules,
  makeApp,
  type TestCtx,
} from './helpers';
import { sha256 } from '../src/auth';
import { classifyError, explainRun } from '../src/why';

describe('changes: markers, impact, and what an alert points at', () => {
  let ctx: TestCtx;
  let api: Record<string, string>;
  let org: string;
  let agent: string;
  const ids: Record<string, string> = {};
  let n = 100;
  const run = (
    slug: string,
    minsAgo: number,
    status: 'passed' | 'failed',
    ms: number,
    err: string | null = null,
    steps: Record<string, number> = {},
  ) => {
    const uid = `job-${n++}`;
    return ctx.db
      .query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms, error) VALUES ($1,$1, now() - make_interval(mins => $2), $3,$4,$5,'local','hq',$6,$7,$8,$9)`,
        [uid, minsAgo, ids[slug], org, agent, slug, status, ms, err],
      )
      .then(() =>
        Promise.all(
          Object.entries(steps).map(([s, v]) =>
            ctx.db.query(
              'INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,$2,$3, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))',
              [uid, s, v],
            ),
          ),
        ),
      )
      .then(() => uid);
  };
  const post = (url: string, payload: Record<string, string>, h: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...h, ...form }, payload: enc(payload) });
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://mon.example.com' });
    for (const [name, slug, tags] of [
      ['Checkout', 'checkout', 'shop'],
      ['Search', 'search', 'shop'],
      ['Billing', 'billing', 'finance'],
    ] as const) {
      await addCheckVia(ctx, { name, slug, target: `https://${slug}.example.com`, tags });
    }
    for (const r of (await ctx.db.query('SELECT id, slug FROM checks')).rows) ids[r.slug] = r.id;
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'ci', $2, 'admin', 'test'), ($1, 'ro', $3, 'viewer', 'test')`,
      [org, sha256('cs_ci'), sha256('cs_ro')],
    );
    api = { authorization: 'Bearer cs_ci' };
  });
  after(async () => {
    await ctx.close();
  });

  it('records a change from the API, validates it, and scopes it', async () => {
    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/changes',
      headers: api,
      payload: {
        title: 'deploy shop v1.4.2',
        kind: 'deploy',
        tag: 'shop',
        url: 'https://github.com/acme/shop/releases/v1.4.2',
        ts: new Date(Date.now() - 50 * 60000).toISOString(),
      },
    });
    assert.equal(ok.statusCode, 201);
    for (const [payload, re] of [
      [{ title: '' }, /needs a title/],
      [{ title: 'x', kind: 'party' }, /kind must be/],
      [{ title: 'x', tag: 'a', group: 'b' }, /one thing/],
      [{ title: 'x', check: 'nope' }, /Unknown check/],
      [{ title: 'x', url: 'javascript:alert(1)' }, /http\(s\)/],
      [{ title: 'x', ts: 'yesterday-ish' }, /ts must be/],
      [{ title: 'x', ts: new Date(Date.now() + 3600e3).toISOString() }, /future/],
    ] as const) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/org/changes',
        headers: api,
        payload: payload as object,
      });
      assert.equal(r.statusCode, 400, JSON.stringify(payload));
      assert.match(r.json().error, re);
    }
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/org/changes',
          headers: { authorization: 'Bearer cs_ro' },
          payload: { title: 'x' },
        })
      ).statusCode,
      403,
      'viewer tokens are read-only',
    );
    const nulls = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/changes',
      headers: api,
      payload: {
        title: 'nulls are "not given"',
        kind: 'config',
        check: null,
        tag: null,
        group: null,
        url: null,
        detail: null,
        ts: null,
      },
    });
    assert.equal(nulls.statusCode, 201, nulls.body);
    await ctx.db.query(`DELETE FROM change_events WHERE title LIKE 'nulls%'`);
    const list = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/changes', headers: api })
    ).json().changes;
    assert.equal(list.length, 1);
    assert.equal(list[0].tag, 'shop');
  });

  it('measures runs before against runs after, per check, only for checks in scope', async () => {
    // checkout and search: healthy before the deploy (50 min ago); after it, checkout is much slower and search starts failing. billing is out of scope.
    for (const slug of ['checkout', 'search', 'billing'])
      for (let i = 0; i < 8; i++) {
        await run(slug, 100 - i * 6, 'passed', 200 + i); // 100..58 min ago: before
        await run(
          slug,
          45 - i * 4,
          slug === 'search' && i > 2 ? 'failed' : 'passed',
          slug === 'checkout' ? 900 + i : 200,
          slug === 'search' && i > 2 ? 'timeout' : null,
        ); // 45..17 min ago: after
      }
    const res = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/changes?impact=1', headers: api })
    ).json().changes[0].impact;
    assert.equal(res.windowMin, 50);
    const by = Object.fromEntries(res.rows.map((r: any) => [r.slug, r]));
    assert.deepEqual(Object.keys(by).sort(), ['checkout', 'search'], 'billing is not tagged shop');
    assert.equal(by.checkout.verdict, 'worse');
    assert.ok(by.checkout.p95After > 800 && by.checkout.p95Before < 300);
    assert.equal(by.search.verdict, 'worse');
    assert.ok(by.search.availAfter < by.search.availBefore);
    // a change too recent to judge says so rather than guessing
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/changes',
      headers: api,
      payload: { title: 'just now', tag: 'shop' },
    });
    const all = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/changes?impact=1', headers: api })
    ).json().changes;
    assert.equal(all[0].title, 'just now');
    assert.equal(all[0].impact, null);
  });

  it('the changes page, the sidebar and the check chart show it; the page escapes text', async () => {
    await post('/changes', { title: '<script>alert(1)</script>', kind: 'config', tag: '' });
    const p = (await ctx.app.inject({ method: 'GET', url: '/changes', headers: ADMIN })).body;
    for (const re of [
      /deploy shop v1\.4\.2/,
      /badge bad">Got worse/,
      /badge warn">Watching/,
      /href="\/changes"/,
    ])
      assert.match(p, re);
    assert.ok(!p.includes('<script>alert(1)</script>'));
    assert.equal((await post('/changes', { title: 'nope' }, VIEWER)).statusCode, 403);
    assert.match((await post('/changes', { title: '', kind: 'deploy' })).body, /needs a title/);
    const chart = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${ids.checkout}`, headers: ADMIN })
    ).body;
    assert.match(chart, /deploy: deploy shop v1\.4\.2/);
    const billing = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${ids.billing}`, headers: ADMIN })
    ).body;
    assert.ok(
      !billing.includes('deploy shop v1.4.2'),
      'a tag-scoped change is not drawn on other checks',
    );
  });

  it('is invisible to other teams', async () => {
    await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other','Other')`);
    const other = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'other'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'o', $2, 'admin', 'test')`,
      [other, sha256('cs_other')],
    );
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/org/changes',
      headers: { authorization: 'Bearer cs_other' },
    });
    assert.deepEqual(r.json().changes, []);
  });

  it('classifies errors', () => {
    for (const [e, re] of [
      ['getaddrinfo ENOTFOUND shop.example.com', /did not resolve/],
      ['connect ECONNREFUSED 10.0.0.5:443', /refused/],
      ['x509: certificate has expired', /TLS handshake/],
      ['dial tcp: i/o timeout', /timed out/],
      ['connect EHOSTUNREACH', /no route/],
      ['read ECONNRESET', /cut part-way/],
    ] as const)
      assert.match(classifyError(e), re, e);
    assert.equal(classifyError('assertion failed: status 500'), '');
  });

  it('says which step is slow, and whether one site or everyone is affected', async () => {
    for (let i = 0; i < 12; i++)
      await run('checkout', 2000 + i * 30, 'passed', 400, null, {
        dns: 20,
        connect: 30,
        ttfb: 300,
        download: 50,
      });
    const slow = await run('checkout', 1, 'passed', 1100, null, {
      dns: 22,
      connect: 31,
      ttfb: 950,
      download: 97,
    });
    let why = await explainRun(ctx.db, ids.checkout, slow);
    assert.match(why, /Slower than this agent usually sees: ttfb 950 ms \(usually 300 ms\)/);
    assert.ok(!/dns|connect/.test(why.split('usually sees:')[1]), 'normal steps are not blamed');
    // a second agent that still succeeds: only this one fails
    const a2 = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash) VALUES ('remote','branch','x') RETURNING id`,
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms) VALUES ('job-9001','r', now(), $1,$2,$3,'remote','branch','checkout','passed',300)`,
      [ids.checkout, org, a2],
    );
    const bad = await run('checkout', 0, 'failed', 5000, 'dial tcp: i/o timeout');
    why = await explainRun(ctx.db, ids.checkout, bad);
    assert.match(
      why,
      /Only 1 of 2 agents fails \(local, at site hq\), while the other still succeeds/,
    );
    assert.match(why, /timed out/);
    await ctx.db.query(`UPDATE runs SET status = 'failed' WHERE uid = 'job-9001'`);
    assert.match(
      await explainRun(ctx.db, ids.checkout, bad),
      /Every agent that ran it recently is failing \(2 of 2\)/,
    );
  });

  it('an alert that fires shortly after a change names it, and says what it points at', async () => {
    await ctx.db.query(`DELETE FROM runs WHERE check_id = $1`, [ids.search]);
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, threshold, consecutive, channel_id, org_id) VALUES ('Search down','consecutive_failures',0,1,(SELECT id FROM alert_channels WHERE name='hook'),$1)`,
      [org],
    );
    await post('/changes', { title: 'deploy search v9', kind: 'deploy', tag: '' });
    const uid = await run('search', 0, 'failed', 3000, 'getaddrinfo ENOTFOUND search.example.com');
    const sent: { body: string }[] = [];
    const fetch = async (_u: string, i: { body: string }) => {
      sent.push(i);
      return { ok: true, status: 200 };
    };
    await lookAtRules({ db: ctx.db, cfg: ctx.cfg, fetch }, ids.search, agent);
    assert.equal(sent.length, 1);
    const msg = JSON.parse(sent[0].body).message ?? sent[0].body;
    assert.match(
      msg,
      /^\[FIRING\] Search down: Search from local: failed\. Getaddrinfo ENOTFOUND search\.example\.com\. Look at DNS for the name/,
    );
    assert.match(msg, /Recent changes: deploy "deploy search v9"/);
    const rp = (await ctx.app.inject({ method: 'GET', url: `/runs/${uid}`, headers: ADMIN })).body;
    // the run page explains the failure in one card, with the change made shortly before it
    assert.match(rp, /data-failure/);
    assert.match(rp, /Changed in the hour before<\/dt><dd><ul><li>Deploy “deploy search v9”/);
  });
});
