import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { slaReport, monthRange } from '../src/sla';
import { clearStatusCache } from '../src/statuspage';
import { assertText } from './dom';

const MIN = 60_000;
describe('SLA reports and status pages', () => {
  let ctx: TestCtx;
  let main: string;
  let agent: string;
  let orgId: string;
  let seq = 0;
  const post = (
    url: string,
    payload: Record<string, string>,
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
  const run = async (
    checkId: string,
    ts: Date,
    status: 'passed' | 'failed',
    o: { maintenance?: boolean; ms?: number } = {},
  ) => {
    const uid = `t-${++seq}`;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, target, status, duration_ms, maintenance)
      VALUES ($1,$1,$2,$3,$4,'local','hq','x','x','https://secret-target.internal/path',$5,$6,$7)`,
      [uid, ts, checkId, agent, status, o.ms ?? 100, o.maintenance ?? false],
    );
  };
  const idOf = async (slug: string) =>
    (await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [slug])).rows[0].id as string;
  // 1 Oct 2026, 00:00 UTC
  const T0 = Date.UTC(2026, 9, 1);

  before(async () => {
    ctx = await makeApp();
    agent = (await ctx.db.query(`SELECT id FROM agents LIMIT 1`)).rows[0].id;
    orgId = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      target: 'https://secret-target.internal/path',
      group_name: 'shop',
    });
    await addCheckVia(ctx, { name: 'Search', slug: 'search' });
    main = await idOf('checkout');
    // Checkout, every 10 minutes: 20 runs. Two failed in a row at runs 5-6 (an outage), one lone failure at 12, two failures during maintenance at 15-16.
    for (let i = 0; i < 20; i++) {
      const failed = i === 5 || i === 6 || i === 12 || i === 15 || i === 16;
      await run(main, new Date(T0 + i * 10 * MIN), failed ? 'failed' : 'passed', {
        maintenance: i === 15 || i === 16,
        ms: 100 + i,
      });
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('parses months', () => {
    assert.deepEqual(monthRange('2026-10'), {
      from: new Date('2026-10-01T00:00:00Z'),
      to: new Date('2026-11-01T00:00:00Z'),
    });
    assert.equal(monthRange('2026-13'), null);
    assert.equal(monthRange('nope'), null);
  });

  it('computes availability, outages and downtime, leaving maintenance out', async () => {
    const { from, to } = monthRange('2026-10')!;
    const rows = await slaReport(ctx.db, orgId, from, to, { target: 99 });
    const c = rows.find((r) => r.slug === 'checkout')!;
    assert.equal(c.total, 18, 'two maintenance runs are excluded');
    assert.equal(c.excluded, 2);
    assert.equal(c.passed, 15);
    assert.equal(c.availability, 83.333);
    assert.equal(c.outages, 1, 'a single failed run is a blip, two in a row is an outage');
    assert.equal(c.outage_minutes, 20, 'from the first failed run to the next passing run');
    assert.equal(c.longest_outage_minutes, 20);
    assert.equal(c.met, false);
    assert.ok(c.p95_ms! >= 100);
    const s = rows.find((r) => r.slug === 'search')!;
    assert.equal(s.availability, null);
    assert.equal(s.met, null);
    assert.equal((await slaReport(ctx.db, orgId, from, to, { group: 'shop' })).length, 1);
  });

  it('counts an outage that is still going', async () => {
    const c = await idOf('search');
    const t = Date.now() - 30 * MIN;
    await run(c, new Date(t), 'failed');
    await run(c, new Date(t + 10 * MIN), 'failed');
    await run(c, new Date(t + 20 * MIN), 'failed');
    const row = (
      await slaReport(
        ctx.db,
        orgId,
        new Date(Date.now() - 86400000),
        new Date(Date.now() + 86400000),
      )
    ).find((r) => r.slug === 'search')!;
    assert.equal(row.outages, 1);
    assert.ok(row.outage_minutes >= 29, `got ${row.outage_minutes}`);
  });

  it('shows the report and a CSV, and defends the CSV against spreadsheet formulas', async () => {
    const page = await get('/sla?month=2026-10&target=99.9');
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Checkout/);
    assert.match(page.body, /83\.333%/);
    assertText(page.body, '0 of 1 checks met 99.9%');
    assert.doesNotMatch(page.body, /&lt;span/, 'no markup shown as text');
    assert.match(
      (await get('/sla?month=garbage&target=-4')).body,
      /99\.9%/,
      'bad input falls back to defaults',
    );
    await addCheckVia(ctx, { name: '=HYPERLINK("http://evil")', slug: 'evil' });
    const csv = await get('/sla.csv?month=2026-10&target=99');
    assert.match(String(csv.headers['content-type']), /text\/csv/);
    assert.match(String(csv.headers['content-disposition']), /sla-2026-10\.csv/);
    assert.match(csv.body, /^check,type,group,month,runs,passed,availability_pct/);
    assert.match(csv.body, /Checkout,http,shop,2026-10,18,15,83\.333,99,no,1,20,20,/);
    assert.ok(
      !/^=HYPERLINK/m.test(csv.body) && csv.body.includes(`"'=HYPERLINK(""http://evil"")"`),
      'formula is neutralised',
    );
  });

  it("keeps one team's checks out of another team's report", async () => {
    await post('/settings/orgs', { name: 'Other' });
    const other = { ...ADMIN, cookie: 'cs_org=other' };
    assert.ok(!(await get('/sla?month=2026-10', other)).body.includes('Checkout'));
    assert.ok(!(await get('/sla.csv?month=2026-10', other)).body.includes('Checkout'));
  });

  describe('status page', () => {
    let pid: string;
    it('is created as a draft and answers 404 until published', async () => {
      assert.equal(
        (await post('/status-pages', { title: 'Acme <b>services</b>', slug: 'acme' })).statusCode,
        302,
      );
      pid = (await ctx.db.query(`SELECT id FROM status_pages WHERE slug = 'acme'`)).rows[0].id;
      assert.equal((await post('/status-pages', { title: 'dup', slug: 'acme' })).statusCode, 400);
      assert.equal(
        (await post('/status-pages', { title: 'x', slug: 'Bad Slug!' })).statusCode,
        400,
      );
      assert.equal(
        (await post('/status-pages', { title: 'nope', slug: 'viewer-page' }, VIEWER)).statusCode,
        403,
      );
      assert.equal((await ctx.app.inject({ method: 'GET', url: '/status/acme' })).statusCode, 404);
    });
    it('shows labels, state and uptime to anyone, and nothing private', async () => {
      assert.equal(
        (
          await post(`/status-pages/${pid}/components`, {
            check_id: main,
            label: 'Online checkout',
          })
        ).statusCode,
        302,
      );
      await post(`/status-pages/${pid}`, {
        title: 'Acme <b>services</b>',
        description: 'Live status',
        banner: 'Investigating slow payments',
        published: 'on',
      });
      // a fresh pass and a fresh failure on different agents' worth of history: latest run decides
      await ctx.db.query(`UPDATE agents SET name = 'agent-xyz-private'`); // a distinctive name, so a leak cannot hide in common words
      await run(main, new Date(Date.now() - 60_000), 'passed');
      clearStatusCache();
      const r = await ctx.app.inject({ method: 'GET', url: '/status/acme' }); // no credentials at all
      assert.equal(r.statusCode, 200);
      assert.match(String(r.headers['content-type']), /text\/html/);
      assert.match(r.body, /Online checkout/);
      assert.match(r.body, /Investigating slow payments/);
      assert.match(r.body, /All systems operational/);
      assert.ok(!r.body.includes('Acme <b>'), 'title is escaped');
      assert.match(r.body, /Acme &lt;b&gt;services/);
      for (const secret of [
        'secret-target.internal',
        'Checkout<',
        'agent-xyz-private',
        '/runs/',
        main,
      ])
        assert.ok(!r.body.includes(secret), `leaked ${secret}`);
      assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
      const j = (await ctx.app.inject({ method: 'GET', url: '/status/acme?format=json' })).json();
      assert.equal(j.components[0].name, 'Online checkout');
      assert.equal(j.components[0].status, 'operational');
      assert.ok(!JSON.stringify(j).includes('secret-target') && !JSON.stringify(j).includes(main));
      assert.equal(
        (await ctx.app.inject({ method: 'GET', url: '/status/acme.json' })).json().overall,
        'operational',
      );
    });
    it('turns red when the check is failing, and lists the outage', async () => {
      const t = Date.now();
      await run(main, new Date(t - 5000), 'failed');
      await run(main, new Date(t - 4000), 'failed');
      clearStatusCache();
      const j = (await ctx.app.inject({ method: 'GET', url: '/status/acme.json' })).json();
      assert.equal(j.overall, 'down');
      assert.equal(j.components[0].status, 'down');
      assert.equal(j.incidents.length, 1);
      assert.equal(j.incidents[0].component, 'Online checkout');
      assert.equal(j.incidents[0].ended, null);
      assert.match(
        (await ctx.app.inject({ method: 'GET', url: '/status/acme' })).body,
        /Service disruption/,
      );
    });
    it("hides an unpublished page again and refuses other teams' checks", async () => {
      const other = { ...ADMIN, cookie: 'cs_org=other' };
      await post('/settings/orgs', { name: 'Third' });
      await addCheckVia({ ...ctx } as TestCtx, { name: 'Mine', slug: 'mine' });
      const mine = await idOf('mine');
      const r = await post(
        `/status-pages/${pid}/components`,
        { check_id: mine, label: 'x' },
        other,
      );
      assert.equal(r.statusCode, 302, 'page is not theirs: ignored');
      const foreign = await post(`/status-pages/${pid}/components`, {
        check_id: '00000000-0000-4000-8000-000000000000',
        label: 'x',
      });
      assert.equal(foreign.statusCode, 400);
      assert.equal(
        (await post(`/status-pages/${pid}`, { title: 'hijack', published: 'on' }, other))
          .statusCode,
        302,
      );
      assert.equal(
        (await ctx.db.query('SELECT title FROM status_pages WHERE id = $1', [pid])).rows[0].title,
        'Acme <b>services</b>',
      );
      await post(`/status-pages/${pid}`, { title: 'Acme <b>services</b>' }); // unchecked box = unpublish
      assert.equal((await ctx.app.inject({ method: 'GET', url: '/status/acme' })).statusCode, 404);
      assert.equal(
        (await ctx.app.inject({ method: 'GET', url: '/status/does-not-exist' })).statusCode,
        404,
      );
      assert.equal(
        (await ctx.app.inject({ method: 'GET', url: '/status/..%2Fsettings' })).statusCode,
        404,
      );
    });
  });
});
