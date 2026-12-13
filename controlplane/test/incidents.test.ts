import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';

describe('status page incidents', () => {
  let ctx: TestCtx;
  let pid: string;
  let iid: string;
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
  const pub = async () => (await ctx.app.inject({ method: 'GET', url: '/status/acme' })).body;
  const json = async () =>
    (await ctx.app.inject({ method: 'GET', url: '/status/acme?format=json' })).json();
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
    await post('/status-pages', { title: 'Acme', slug: 'acme' });
    pid = (await ctx.db.query(`SELECT id FROM status_pages WHERE slug = 'acme'`)).rows[0].id;
    await post(`/status-pages/${pid}`, { title: 'Acme', published: 'on' });
    await post(`/status-pages/${pid}/components`, {
      check_id: (await ctx.db.query(`SELECT id FROM checks`)).rows[0].id,
      label: 'Checkout',
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('posts an incident that shows on the public page and marks it degraded', async () => {
    assert.match(
      (await post(`/status-pages/${pid}/incidents`, { title: '', body: 'x' })).body,
      /title and a first update/,
    );
    assert.equal(
      (
        await post(`/status-pages/${pid}/incidents`, {
          title: 'Checkout is <slow>',
          impact: 'minor',
          body: 'We are investigating.',
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (await post(`/status-pages/${pid}/incidents`, { title: 'nope', body: 'x' }, VIEWER))
        .statusCode,
      403,
    );
    iid = (await ctx.db.query(`SELECT id FROM status_incidents`)).rows[0].id;
    const p = await pub();
    assert.match(p, /Active incidents/);
    assert.match(p, /Checkout is &lt;slow&gt;/);
    assert.match(p, /We are investigating\./);
    assert.ok(!p.includes('<slow>'));
    assert.match(p, /Partial disruption/);
    const j = await json();
    assert.equal(j.posted.length, 1);
    assert.equal(j.overall, 'degraded');
  });

  it('a major incident makes the page say outage; updates build a timeline, newest first', async () => {
    await ctx.db.query(`UPDATE status_incidents SET impact = 'major'`);
    await post(`/status-pages/${pid}/incidents/${iid}/update`, {
      status: 'identified',
      body: 'A bad deploy. Rolling back.',
    });
    const { clearStatusCache } = await import('../src/statuspage');
    clearStatusCache();
    const j = await json();
    assert.equal(j.overall, 'down');
    assert.deepEqual(
      j.posted[0].updates.map((u: any) => u.status),
      ['identified', 'investigating'],
    );
    assert.equal(j.posted[0].status, 'identified');
  });

  it('resolving moves it to resolved incidents and clears the banner state', async () => {
    await post(`/status-pages/${pid}/incidents/${iid}/update`, {
      status: 'resolved',
      body: 'Fixed.',
    });
    const { clearStatusCache } = await import('../src/statuspage');
    clearStatusCache();
    const p = await pub();
    assert.match(p, /Resolved incidents/);
    assert.ok(!/Active incidents/.test(p));
    const j = await json();
    assert.notEqual(j.overall, 'down');
    assert.ok(j.posted[0].resolved);
    assert.match(
      (
        await post(`/status-pages/${pid}/incidents/${iid}/update`, {
          status: 'monitoring',
          body: 'again',
        })
      ).headers.location ?? '',
      /status-pages/,
      'a resolved incident is closed',
    );
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM status_incident_updates`)).rows[0].n,
      3,
    );
  });

  it('old resolved incidents drop off; the admin page lists them with updates', async () => {
    const admin = (await ctx.app.inject({ method: 'GET', url: '/status-pages', headers: ADMIN }))
      .body;
    assert.match(admin, /Post an incident/);
    assert.match(admin, /Fixed\./);
    await ctx.db.query(`UPDATE status_incidents SET resolved_at = now() - interval '20 days'`);
    const { clearStatusCache } = await import('../src/statuspage');
    clearStatusCache();
    assert.equal((await json()).posted.length, 0);
  });

  it('is audited', async () => {
    assert.ok(
      (
        await ctx.db.query(
          `SELECT 1 FROM audit_log WHERE action IN ('status_incident.create', 'status_incident.update')`,
        )
      ).rowCount! >= 2,
    );
  });
});
