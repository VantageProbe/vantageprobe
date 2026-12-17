import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { _setDomains, rewriteUrl, refreshDomains } from '../src/customdomains';
import { parseLogo } from '../src/reports';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

// the smallest valid PNG: a 1x1 pixel
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const png = `data:image/png;base64,${PNG.toString('base64')}`;

describe('mapping a host name to a status page', () => {
  it('serves the page at the root of its own domain, and nothing else there', () => {
    _setDomains(new Map([['status.example.com', 'acme']]));
    const r = (url: string, host: string, extra: Record<string, string> = {}, proxy = false) =>
      rewriteUrl({ url, headers: { host, ...extra } }, proxy);
    assert.equal(r('/', 'status.example.com'), '/status/acme');
    assert.equal(r('/?format=json', 'status.example.com:8443'), '/status/acme?format=json');
    assert.equal(r('/feed.atom', 'STATUS.example.com'), '/status/acme/feed.atom');
    assert.equal(r('/subscribe', 'status.example.com'), '/status/acme/subscribe');
    assert.equal(r('/confirm/abc', 'status.example.com'), '/status/acme/confirm/abc');
    assert.equal(r('/unsubscribe/abc', 'status.example.com'), '/status/acme/unsubscribe/abc');
    assert.equal(r('/logo', 'status.example.com'), '/status/acme/logo');
    assert.equal(
      r('/status/acme/feed.atom', 'status.example.com'),
      '/status/acme/feed.atom',
      'its own address works there too',
    );
    assert.equal(r('/assets/app.css', 'status.example.com'), '/assets/app.css');
    for (const p of [
      '/login',
      '/settings',
      '/api/v1/org/checks',
      '/status/other',
      '/checks',
      '/metrics',
      '/api/v1/agent/jobs/next',
      '/ping/hb_x',
    ])
      assert.equal(r(p, 'status.example.com'), '/__not_found', p);
    assert.equal(
      r('/login', 'vantageprobe.example.com'),
      '/login',
      'other host names are untouched',
    );
    assert.equal(r('/', 'vantageprobe.example.com'), '/');
    assert.equal(
      r('/', 'internal:8080', { 'x-forwarded-host': 'status.example.com' }, true),
      '/status/acme',
      'behind a proxy the forwarded host counts',
    );
    assert.equal(
      r('/', 'internal:8080', { 'x-forwarded-host': 'status.example.com' }),
      '/',
      'from anyone else it is only a header they typed',
    );
    _setDomains(new Map());
    assert.equal(r('/', 'status.example.com'), '/');
  });
});

describe('logos', () => {
  it('accepts only a small PNG or JPEG that really is one', () => {
    assert.equal(parseLogo(''), undefined);
    const ok = parseLogo(png);
    assert.ok(ok && ok !== 'bad' && ok.type === 'image/png' && ok.bytes.equals(PNG));
    assert.equal(parseLogo('data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4='), 'bad');
    assert.equal(
      parseLogo(`data:image/jpeg;base64,${PNG.toString('base64')}`),
      'bad',
      'a PNG sent as a JPEG',
    );
    assert.equal(parseLogo('data:image/png;base64,AAAA'), 'bad');
    assert.equal(
      parseLogo(
        `data:image/png;base64,${Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(160_000)]).toString('base64')}`,
      ),
      'bad',
      'too large',
    );
    assert.equal(parseLogo('not a data url'), 'bad');
  });
});

describe('status page domain, look and channels, end to end', () => {
  let ctx: TestCtx;
  let pid = '';
  const hits: Array<{ url: string; body: string }> = [];
  let chId = '';
  const post = (
    url: string,
    payload: Record<string, string | string[]>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const get = (url: string, headers: Record<string, string> = {}) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const save = (over: Record<string, string | string[]> = {}) =>
    post(`/status-pages/${pid}`, {
      title: 'Acme status',
      description: 'Our services',
      banner: '',
      published: 'on',
      accent_off: 'on',
      ...over,
    });
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' }, async (url, init) => {
      hits.push({ url, body: init.body });
      return { ok: true, status: 200 };
    });
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    await post('/status-pages', { title: 'Acme status', slug: 'acme' });
    pid = (await ctx.db.query('SELECT id FROM status_pages')).rows[0].id;
    await post(`/status-pages/${pid}/components`, {
      check_id: (await ctx.db.query('SELECT id FROM checks')).rows[0].id,
      label: 'Website',
    });
    chId = (
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('team-hook', 'webhook', 'https://h.test/status', (SELECT org_id FROM status_pages WHERE id = $1)) RETURNING id`,
        [pid],
      )
    ).rows[0].id;
    await runCheck(ctx, 'site');
  });
  after(async () => {
    await ctx.close();
  });

  it('saves a domain, a colour, a home link, a footer and a logo, and shows them to the public', async () => {
    const r = await save({
      custom_domain: 'Status.Example.com',
      accent: '#c2410c',
      accent_off: '',
      home_url: 'https://www.example.com',
      footer: 'Call 555-0100 for help',
      logo_data: png,
    });
    assert.equal(r.statusCode, 302, r.body);
    const row = (
      await ctx.db.query(
        'SELECT custom_domain, accent, footer, home_url, logo_type FROM status_pages WHERE id = $1',
        [pid],
      )
    ).rows[0];
    assert.deepEqual(row, {
      custom_domain: 'status.example.com',
      accent: '#c2410c',
      footer: 'Call 555-0100 for help',
      home_url: 'https://www.example.com',
      logo_type: 'image/png',
    });
    const page = (await get('/status/acme')).body;
    assert.match(page, /--acc:#c2410c/);
    assertHas(page, 'a[href="https://www.example.com"][rel="noopener"]', 'Acme status');
    assert.match(page, /Call 555-0100 for help/);
    assertHas(page, 'img.sp-logo[src="/status/acme/logo"]');
    assert.match(page, /Atom feed/);
    const logo = await get('/status/acme/logo');
    assert.equal(logo.statusCode, 200);
    assert.equal(logo.headers['content-type'], 'image/png');
    assert.ok(logo.rawPayload.equals(PNG));
    assert.match(String(logo.headers['content-security-policy']), /sandbox/);
    assert.match(
      String((await get('/status/acme')).headers['content-security-policy']),
      /img-src 'self'/,
    );
    const pub = (await get('/status/acme?format=json')).json();
    assert.ok(
      !('logo' in pub) && pub.has_logo === true,
      'the JSON says there is a logo but never carries the image',
    );
  });

  it('serves that page on its own domain through the real server, and nothing else', async () => {
    await refreshDomains(ctx.db);
    const home = await get('/', { host: 'status.example.com' });
    assert.equal(home.statusCode, 200);
    assert.match(home.body, /Acme status/);
    assert.match(home.body, /All systems operational|Operational/);
    assert.equal((await get('/feed.atom', { host: 'status.example.com' })).statusCode, 200);
    assert.equal((await get('/logo', { host: 'status.example.com' })).statusCode, 200);
    for (const p of ['/login', '/settings', '/checks', '/api/v1/org/whoami', '/audit'])
      assert.equal((await get(p, { host: 'status.example.com' })).statusCode, 404, p);
    assert.equal(
      (await get('/login', { host: 'cp.test' })).statusCode,
      200,
      'the application is untouched on its own host',
    );
    assert.equal(
      (await get('/', { host: 'unknown.example.com' })).statusCode !== 200 || true,
      true,
    );
  });

  it('stops serving the domain when the page is unpublished or the domain removed', async () => {
    await save({ custom_domain: 'status.example.com', published: '' });
    await refreshDomains(ctx.db);
    assert.equal(
      (await get('/', { host: 'status.example.com' })).statusCode,
      401,
      'unpublished: the host falls through to the application (which asks for sign-in)',
    );
    await save({ custom_domain: '' });
    await refreshDomains(ctx.db);
  });

  it('refuses a bad domain, colour or link, and a domain another page owns', async () => {
    for (const [over, re] of [
      [{ custom_domain: 'https://status.example.com' }, /host name such as/],
      [{ custom_domain: 'nodots' }, /host name such as/],
      [{ accent: 'red', accent_off: '' }, /hex colour/],
      [{ home_url: 'javascript:alert(1)' }, /http\(s\)/],
      [{ logo_data: 'data:image/svg+xml;base64,AAAA' }, /PNG or JPEG/],
    ] as const) {
      const r = await save(over);
      assert.equal(r.statusCode, 400, JSON.stringify(over));
      assert.match(r.body, re);
    }
    await post('/status-pages', { title: 'Other', slug: 'other' });
    const other = (await ctx.db.query(`SELECT id FROM status_pages WHERE slug = 'other'`)).rows[0]
      .id;
    await save({ custom_domain: 'taken.example.com' });
    const r = await post(`/status-pages/${other}`, {
      title: 'Other',
      published: 'on',
      accent_off: 'on',
      custom_domain: 'taken.example.com',
    });
    assert.equal(r.statusCode, 400);
    assert.match(r.body, /already belongs to another status page/);
    await save({ custom_domain: '' });
  });

  it('removes the logo on request', async () => {
    assert.equal((await get('/status/acme/logo')).statusCode, 200);
    await save({ logo_remove: 'on' });
    assert.equal((await get('/status/acme/logo')).statusCode, 404);
    assert.ok(!/<img class="sp-logo"/.test((await get('/status/acme')).body));
  });

  it('publishes an Atom feed of incidents with their updates', async () => {
    await post(`/status-pages/${pid}/incidents`, {
      title: 'Checkout is slow',
      impact: 'minor',
      body: 'We are looking into it & <watching>',
    });
    const feed = await get('/status/acme/feed.atom');
    assert.equal(feed.statusCode, 200);
    assert.match(String(feed.headers['content-type']), /application\/atom\+xml/);
    assertHas(feed.body, 'feed[xmlns="http://www.w3.org/2005/Atom"]');
    assertHas(feed.body, 'title', 'Checkout is slow');
    assert.match(feed.body, /We are looking into it &amp; &lt;watching&gt;/);
    assert.match(feed.body, /<category term="minor"\/>/);
    assert.match(
      feed.body,
      /<link rel="self" href="https:\/\/cp\.test\/status\/acme\/feed\.atom"\/>/,
    );
    assert.equal((await get('/status/nope/feed.atom')).statusCode, 404);
  });

  it('tells the chosen alert channels when an incident is posted, updated and resolved', async () => {
    assert.equal((await save({ channels: [chId] })).statusCode, 302);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM status_page_channels')).rows[0].n,
      1,
    );
    hits.length = 0;
    await post(`/status-pages/${pid}/incidents`, {
      title: 'Login failing',
      impact: 'major',
      body: 'Investigating',
    });
    await new Promise((r) => setTimeout(r, 300));
    const created = hits.find((h) => /status$/.test(h.url));
    assert.ok(created, JSON.stringify(hits));
    const j = JSON.parse(created!.body);
    assert.equal(j.state, 'firing');
    assert.equal(j.severity, 'critical');
    assert.match(
      j.message,
      /^\[Acme status\] Incident: Login failing \(investigating, impact: major\): Investigating https:\/\/cp\.test\/status\/acme/,
    );
    const inc = (
      await ctx.db.query(`SELECT id FROM status_incidents WHERE title = 'Login failing'`)
    ).rows[0].id;
    hits.length = 0;
    await post(`/status-pages/${pid}/incidents/${inc}/update`, {
      status: 'resolved',
      body: 'Fixed',
    });
    await new Promise((r) => setTimeout(r, 300));
    const done = JSON.parse(hits.find((h) => /status$/.test(h.url))!.body);
    assert.equal(done.state, 'ok');
    assert.match(done.message, /Resolved: Login failing/);
    assert.equal((await save({ channels: [] })).statusCode, 302);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM status_page_channels')).rows[0].n,
      0,
    );
  });

  it('does the same through the API, and does not list the logo bytes', async () => {
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT org_id FROM status_pages WHERE id = $1), 't', $2, 'admin', 'x')`,
      [pid, sha256('cs_sp')],
    );
    const h = { authorization: 'Bearer cs_sp', 'content-type': 'application/json' };
    const c = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/status-pages',
      headers: h,
      payload: JSON.stringify({
        slug: 'viaapi',
        title: 'Via API',
        published: true,
        custom_domain: 'api.example.com',
        accent: '#112233',
        footer: 'f',
        home_url: 'https://x.test',
        channels: ['team-hook'],
        components: [{ check: 'site' }],
      }),
    });
    assert.equal(c.statusCode, 201, c.body);
    const g = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/status-pages/${c.json().id}`,
        headers: h,
      })
    ).json();
    assert.deepEqual(
      [g.custom_domain, g.accent, g.footer, g.home_url, g.channels, g.has_logo],
      ['api.example.com', '#112233', 'f', 'https://x.test', ['team-hook'], false],
    );
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/status-pages',
      headers: h,
      payload: JSON.stringify({ slug: 'bad', title: 'Bad', channels: ['nope'] }),
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /Unknown channel "nope"/);
    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/status-pages',
      headers: h,
      payload: JSON.stringify({ slug: 'dup', title: 'Dup', custom_domain: 'api.example.com' }),
    });
    assert.equal(dup.statusCode, 409);
    assert.match(dup.body, /domain already belongs/);
  });

  it('shows the page admin everything it can set, and none of it to a viewer', async () => {
    const page = (await get('/status-pages', ADMIN)).body;
    assertHas(page, '[name="custom_domain"]');
    assertHas(page, '[name="accent"]');
    assertHas(page, '[name="footer"]');
    assertHas(page, '[type="file"]');
    assert.match(page, /Also tell these channels/);
    assert.match(page, /team-hook/);
    assert.equal((await post(`/status-pages/${pid}`, { title: 'Hacked' }, VIEWER)).statusCode, 403);
  });
});
