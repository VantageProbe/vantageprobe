import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { loadSnapshot } from '../src/snapshots';
import { _resetSubscribeLimits } from '../src/subscribe';
import { clearStatusCache } from '../src/statuspage';
import { assertHas } from './dom';

type Mail = { to: string; subject: string; text: string };

describe('shareable snapshots and status page subscriptions', () => {
  let ctx: TestCtx;
  let mails: Mail[];
  let hooks: { url: string; body: any }[];
  let checkId: string;
  let pageId: string;
  let token: string;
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
  const pub = (url: string) => ctx.app.inject({ method: 'GET', url });
  const tokenIn = (body: string, re: RegExp) => re.exec(body)![0];
  before(async () => {
    mails = [];
    hooks = [];
    ctx = await makeApp(
      { publicUrl: 'https://mon.example.com' },
      async (url, init) => {
        hooks.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
      async (m: Mail) => {
        mails.push(m);
      },
    );
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      target: 'https://secret.internal.example/checkout',
    });
    checkId = (await ctx.db.query(`SELECT id FROM checks`)).rows[0].id;
    await runCheck(ctx, 'checkout', { duration_ms: 120 });
    await runCheck(ctx, 'checkout', {
      status: 'failed',
      error: 'connect ECONNREFUSED 10.1.2.3:443 token=hunter2-value',
      duration_ms: 3000,
    });
    await runCheck(ctx, 'checkout', { duration_ms: 140 });
    await post('/status-pages', { title: 'Acme', slug: 'acme' });
    pageId = (await ctx.db.query(`SELECT id FROM status_pages`)).rows[0].id;
    await post(`/status-pages/${pageId}`, { title: 'Acme', published: 'on' });
  });
  after(async () => {
    await ctx.close();
  });

  it('creates a snapshot link that works without signing in, shows the numbers, and hides the target by default', async () => {
    const r = await post(`/checks/${checkId}/share`, {
      title: 'Checkout, for the ISP',
      hours: '24',
      expires_hours: '24',
      include_errors: 'on',
    });
    assert.equal(r.statusCode, 200);
    token = tokenIn(r.body, /snap_[A-Za-z0-9_-]+/);
    const p = await pub(`/snapshot/${token}`);
    assert.equal(p.statusCode, 200);
    for (const re of [
      /Checkout, for the ISP/,
      /66\.667%/,
      /of 3 runs passed/,
      /failed runs/,
      /ECONNREFUSED 10\.1\.2\.3:443/,
      /noindex/,
    ])
      assert.match(p.body, re);
    assert.ok(!p.body.includes('secret.internal.example'), 'the target is not shared unless asked');
    assert.match(String(p.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(p.headers['referrer-policy'], 'no-referrer');
    assert.match(p.body, /data-spec=/);
    assert.equal((await pub('/snapshot/snap_nope')).statusCode, 404);
    assert.equal((await pub('/snapshot/' + token + 'x')).statusCode, 404);
  });

  it('can include the target and leave out error text; the title and text are escaped', async () => {
    const r = await post(`/checks/${checkId}/share`, {
      title: '<img src=x onerror=alert(1)>',
      hours: '6',
      expires_hours: '',
      include_target: 'on',
    });
    const t = tokenIn(r.body, /snap_[A-Za-z0-9_-]+/);
    const p = (await pub(`/snapshot/${t}`)).body;
    assert.match(p, /secret\.internal\.example/);
    assert.ok(!/ECONNREFUSED/.test(p), 'error text is off unless chosen');
    assert.ok(!p.includes('<img src=x'), 'escaped');
    assert.match(p, /&lt;img/);
    assert.ok(!/link valid until/.test(p));
  });

  it('is frozen: later runs and edits do not change it, and it can expire or be revoked', async () => {
    await runCheck(ctx, 'checkout', { status: 'failed', error: 'later', duration_ms: 10 });
    assert.match((await pub(`/snapshot/${token}`)).body, /of 3 runs passed/);
    await ctx.db.query(`UPDATE checks SET name = 'Renamed' WHERE id = $1`, [checkId]);
    assert.match((await pub(`/snapshot/${token}`)).body, /Checkout/);
    await ctx.db.query(
      `UPDATE snapshots SET expires_at = now() - interval '1 minute' WHERE title = 'Checkout, for the ISP'`,
    );
    assert.equal((await pub(`/snapshot/${token}`)).statusCode, 404, 'expired');
    await ctx.db.query(
      `UPDATE snapshots SET expires_at = NULL WHERE title = 'Checkout, for the ISP'`,
    );
    assert.equal((await pub(`/snapshot/${token}`)).statusCode, 200);
    const id = (
      await ctx.db.query(`SELECT id FROM snapshots WHERE title = 'Checkout, for the ISP'`)
    ).rows[0].id;
    assert.equal((await post(`/snapshots/${id}/revoke`, {}, VIEWER)).statusCode, 403);
    await post(`/snapshots/${id}/revoke`, {});
    assert.equal((await pub(`/snapshot/${token}`)).statusCode, 404, 'revoked');
    assert.match((await get('/snapshots')).body, /revoked/i);
    assert.ok(
      (await ctx.db.query(`SELECT views FROM snapshots WHERE id = $1`, [id])).rows[0].views >= 3,
      'views are counted',
    );
    assert.equal(await loadSnapshot(ctx.db, token), null);
  });

  it('only stores a hash of the link, belongs to one team, and validates its form', async () => {
    assert.ok(
      !(await ctx.db.query(`SELECT token_hash FROM snapshots`)).rows.some(
        (r) => r.token_hash === token,
      ),
    );
    assert.match(
      (await post(`/checks/${checkId}/share`, { hours: '5', expires_hours: '24' })).body,
      /Pick a period/,
    );
    assert.equal((await post(`/checks/${checkId}/share`, { hours: '24' }, VIEWER)).statusCode, 403);
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    await ctx.db.query(
      `INSERT INTO snapshots (org_id, token_hash, title, payload, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'other'), 'h', 'Theirs', '{}', 'x')`,
    );
    assert.ok(!/Theirs/.test((await get('/snapshots')).body));
  });

  it('email subscription: double opt-in, the same answer for known and unknown addresses, and one-click-safe unsubscribe', async () => {
    _resetSubscribeLimits();
    mails.length = 0;
    clearStatusCache();
    assert.match((await pub('/status/acme')).body, /Subscribe to updates/);
    assertHas((await pub('/status/acme/subscribe')).body, '[type="email"]');
    const a = await post('/status/acme/subscribe', { email: 'ann@example.com' }, {});
    assert.match(a.body, /confirmation link is on its way/);
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /Confirm your subscription to Acme/);
    const confirm = /https:\/\/mon\.example\.com(\/status\/acme\/confirm\/[A-Za-z0-9_-]+)/.exec(
      mails[0].text,
    )![1];
    assert.equal(
      (
        await ctx.db.query(
          `SELECT confirmed FROM status_subscribers WHERE lower(target) = 'ann@example.com'`,
        )
      ).rows[0].confirmed,
      false,
      'not confirmed until the link is opened',
    );
    const again = await post('/status/acme/subscribe', { email: 'ANN@example.com' }, {});
    assert.equal(again.body.includes('confirmation link is on its way'), true);
    assert.equal(mails.length, 1, 'no second mail, no hint that the address is known');
    assert.match(
      (await post('/status/acme/subscribe', { email: 'nonsense' }, {})).body,
      /valid email address/,
    );
    assert.equal((await pub(confirm)).statusCode, 200);
    assert.equal(
      (await pub(confirm)).statusCode,
      200,
      'opening it again (or a mail scanner opening it first) is harmless',
    );
    assert.equal(
      (
        await ctx.db.query(
          `SELECT confirmed FROM status_subscribers WHERE lower(target) = 'ann@example.com'`,
        )
      ).rows[0].confirmed,
      true,
    );
  });

  it('keeps unconfirmed addresses from filling the list: they have their own cap and do not count towards the real one', async () => {
    _resetSubscribeLimits();
    const page = (await ctx.db.query(`SELECT id FROM status_pages WHERE slug = 'acme'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO status_subscribers (page_id, kind, target, confirm_token, unsub_token)
       SELECT $1, 'email', 'p' || g || '@example.com', 'c' || g, 'u' || g FROM generate_series(1, 1000) g`,
      [page],
    );
    await post('/status/acme/subscribe', { email: 'late@example.com' }, {});
    assert.equal(
      (await ctx.db.query(`SELECT 1 FROM status_subscribers WHERE target = 'late@example.com'`))
        .rowCount,
      0,
      'a page full of unconfirmed addresses takes no more',
    );
    await ctx.db.query(`DELETE FROM status_subscribers WHERE target ~ '^p[0-9]+@example.com$'`);
  });

  it('is rate limited, and unpublished pages do not exist', async () => {
    _resetSubscribeLimits();
    for (let i = 0; i < 5; i++)
      await post('/status/acme/subscribe', { email: `r${i}@example.com` }, {});
    assert.equal(
      (await post('/status/acme/subscribe', { email: 'r9@example.com' }, {})).statusCode,
      429,
    );
    await post('/status-pages', { title: 'Draft', slug: 'draft' });
    assert.equal((await pub('/status/draft/subscribe')).statusCode, 404);
    assert.equal(
      (await post('/status/draft/subscribe', { email: 'a@b.test' }, {})).statusCode,
      404,
    );
    assert.equal((await pub('/status/acme/confirm/nonsense')).statusCode, 404);
    _resetSubscribeLimits();
  });

  it('notifies confirmed subscribers (email and admin-added webhooks) when an incident is posted, updated and resolved', async () => {
    mails.length = 0;
    hooks.length = 0;
    await ctx.db.query(
      `UPDATE status_subscribers SET confirmed = true WHERE lower(target) LIKE 'r%@example.com'`,
    ); // r0..r4 confirm; the rest of the list stays as is
    await post(`/status-pages/${pageId}/subscribers/webhook`, { url: 'https://hooks.test/status' });
    assert.match(
      decodeURIComponent(
        String(
          (await post(`/status-pages/${pageId}/subscribers/webhook`, { url: 'ftp://nope' })).body,
        ),
      ),
      /full http\(s\) URL/,
    );
    await post(`/status-pages/${pageId}/incidents`, {
      title: 'Checkout is slow',
      impact: 'minor',
      body: 'We are investigating.',
    });
    const wait = async (f: () => boolean) => {
      for (let i = 0; i < 60 && !f(); i++) await new Promise((r) => setTimeout(r, 50));
    };
    await wait(() => mails.length >= 6 && hooks.length >= 1);
    const to = mails.map((m) => m.to).sort();
    assert.deepEqual(to, [
      'ann@example.com',
      'r0@example.com',
      'r1@example.com',
      'r2@example.com',
      'r3@example.com',
      'r4@example.com',
    ]);
    assert.match(mails[0].subject, /\[Acme\] Checkout is slow/);
    assert.match(mails[0].text, /We are investigating\./);
    assert.match(
      mails[0].text,
      /Unsubscribe: https:\/\/mon\.example\.com\/status\/acme\/unsubscribe\//,
    );
    assert.equal(hooks[0].url, 'https://hooks.test/status');
    assert.deepEqual(
      [hooks[0].body.event, hooks[0].body.incident.title, hooks[0].body.incident.status],
      ['incident_created', 'Checkout is slow', 'investigating'],
    );
    const iid = (await ctx.db.query(`SELECT id FROM status_incidents`)).rows[0].id;
    mails.length = 0;
    hooks.length = 0;
    await post(`/status-pages/${pageId}/incidents/${iid}/update`, {
      status: 'resolved',
      body: 'Fixed.',
    });
    await wait(() => mails.length >= 6 && hooks.length >= 1);
    assert.match(mails[0].subject, /Resolved: Checkout is slow/);
    assert.equal(hooks[0].body.event, 'incident_resolved');
    assert.ok(!mails.some((m) => m.to === 'r9@example.com'), 'unconfirmed addresses get nothing');
  });

  it('a broken subscriber does not stop the others, and is flagged', async () => {
    mails.length = 0;
    await ctx.db.query(
      `INSERT INTO status_subscribers (page_id, kind, target, confirmed, confirm_token, unsub_token) VALUES ($1,'webhook','http://127.0.0.1:1/dead',true,'-','u-dead')`,
      [pageId],
    );
    const { notifySubscribers } = await import('../src/subscribe');
    const failing = async (url: string) => {
      if (url.includes('dead')) throw new Error('connection refused');
      return { ok: true, status: 200 };
    };
    const r = await notifySubscribers(
      ctx.db,
      {
        cfg: ctx.cfg,
        fetch: failing as never,
        mail: async (m: Mail) => {
          mails.push(m);
        },
      },
      pageId,
      { type: 'incident_updated', title: 'T', status: 'monitoring', impact: 'none', body: 'b' },
    );
    assert.ok(r.failed === 1 && r.sent >= 6);
    assert.match(
      (await get('/status-pages')).body,
      /last notification failed: connection refused/i,
    );
  });

  it('a webhook subscriber pointing at the metadata address is refused and never contacted', async () => {
    await ctx.db.query(
      `INSERT INTO status_subscribers (page_id, kind, target, confirmed, confirm_token, unsub_token) VALUES ($1,'webhook','http://169.254.169.254/latest/meta-data/',true,'-','u-meta')`,
      [pageId],
    );
    const { notifySubscribers } = await import('../src/subscribe');
    const contacted: string[] = [];
    await notifySubscribers(
      ctx.db,
      {
        cfg: ctx.cfg,
        fetch: (async (url: string) => {
          contacted.push(url);
          return { ok: true, status: 200 };
        }) as never,
        mail: async () => undefined,
      },
      pageId,
      { type: 'incident_updated', title: 'T', status: 'monitoring', impact: 'none', body: 'b' },
    );
    assert.ok(
      !contacted.some((u) => u.includes('169.254')),
      'the metadata address was not contacted',
    );
    const row = (
      await ctx.db.query(`SELECT last_error FROM status_subscribers WHERE unsub_token = 'u-meta'`)
    ).rows[0];
    assert.match(row.last_error, /link-local/);
  });

  it('unsubscribing needs a click: a link opened by a mail scanner does nothing', async () => {
    const tok = (
      await ctx.db.query(
        `SELECT unsub_token FROM status_subscribers WHERE lower(target) = 'ann@example.com'`,
      )
    ).rows[0].unsub_token;
    const g = await pub(`/status/acme/unsubscribe/${tok}`);
    assert.equal(g.statusCode, 200);
    assert.match(g.body, /Unsubscribe from Acme\?/);
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM status_subscribers WHERE lower(target) = 'ann@example.com'`,
        )
      ).rows[0].n,
      1,
      'GET only asks',
    );
    assert.match(
      (await post(`/status/acme/unsubscribe/${tok}`, {}, {})).body,
      /You are unsubscribed/,
    );
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM status_subscribers WHERE lower(target) = 'ann@example.com'`,
        )
      ).rows[0].n,
      0,
    );
  });
});
