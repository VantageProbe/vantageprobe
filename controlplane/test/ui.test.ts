import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, basic, enc, form, makeApp } from './helpers';
import { assertText } from './dom';

type Ctx = Awaited<ReturnType<typeof makeApp>>;

describe('web UI (basic auth)', () => {
  let ctx: Ctx;
  let checkId = '';
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });
  const post = (
    url: string,
    payload: Record<string, string | string[]> = {},
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });

  it('requires credentials but leaves /healthz open', async () => {
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
    for (const u of ['/', '/checks', '/agents', '/runs', '/alerts']) {
      const r = await ctx.app.inject({ method: 'GET', url: u });
      assert.equal(r.statusCode, 401, u);
      assert.match(String(r.headers['www-authenticate']), /Basic/);
    }
    assert.equal((await get('/', basic('admin', 'wrong-password'))).statusCode, 401);
  });

  it('renders every page for an admin', async () => {
    const want: Record<string, RegExp> = {
      '/': /Overview/,
      '/checks': /Checks/,
      '/checks/new': /New check/,
      '/agents': /Agents/,
      '/runs': /Runs/,
      '/alerts': /Alerts/,
    };
    for (const [u, re] of Object.entries(want)) {
      const r = await get(u);
      assert.equal(r.statusCode, 200, u);
      assert.match(r.body, re, u);
      assert.match(String(r.headers['content-type']), /text\/html/);
    }
  });

  it('creates, edits, pauses, runs and deletes a check', async () => {
    const created = await post('/checks', {
      name: 'Home',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '60',
      timeout_seconds: '30',
      enabled: 'on',
      all_agents: 'on',
      cfg_expect_status: '200',
      cfg_body_contains: 'Example',
      cfg_cert_warn_days: '21',
    });
    assert.equal(created.statusCode, 302);
    checkId = String(created.headers.location).split('/').pop()!;
    const cfg = (await ctx.db.query('SELECT config FROM checks WHERE id = $1', [checkId])).rows[0]
      .config;
    assert.deepEqual(cfg, { expect_status: 200, body_contains: 'Example', cert_warn_days: 21 });

    const detail = await get(`/checks/${checkId}`);
    assert.equal(detail.statusCode, 200);
    assert.match(detail.body, /example\.com/);

    const edited = await post(`/checks/${checkId}`, {
      name: 'Home page',
      type: 'http',
      target: 'https://example.com/',
      interval_seconds: '300',
      timeout_seconds: '30',
      enabled: 'on',
      all_agents: 'on',
    });
    assert.equal(edited.statusCode, 302);
    const row = (
      await ctx.db.query('SELECT name, interval_seconds FROM checks WHERE id = $1', [checkId])
    ).rows[0];
    assert.deepEqual(row, { name: 'Home page', interval_seconds: 300 });

    await post(`/checks/${checkId}/toggle`);
    assert.equal(
      (await ctx.db.query('SELECT enabled FROM checks WHERE id = $1', [checkId])).rows[0].enabled,
      false,
    );
    await post(`/checks/${checkId}/toggle`);

    await post(`/checks/${checkId}/run-now`);
    assert.equal(
      (
        await ctx.db.query(
          'SELECT count(*)::int AS n FROM jobs WHERE check_id = $1 AND status = $2',
          [checkId, 'pending'],
        )
      ).rows[0].n,
      1,
    );
    await post(`/checks/${checkId}/run-now`);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM jobs WHERE check_id = $1', [checkId]))
        .rows[0].n,
      1,
      'run-now does not stack jobs',
    );

    assert.equal((await get('/checks/not-a-uuid')).statusCode, 404);
    await post(`/checks/${checkId}/delete`);
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM checks')).rows[0].n, 0);
  });

  it('assigns a check to specific agents only', async () => {
    await ctx.db.query(`INSERT INTO agents (name, site, token_hash) VALUES ('second', 's2', 'h2')`);
    const agents = (await ctx.db.query('SELECT id, name FROM agents ORDER BY name')).rows;
    const second = agents.find((a) => a.name === 'second').id;
    const r = await post('/checks', {
      name: 'Only second',
      type: 'tcp',
      target: 'db.example:5432',
      interval_seconds: '30',
      timeout_seconds: '10',
      enabled: 'on',
      agent_ids: [second],
    });
    assert.equal(r.statusCode, 302);
    const id = String(r.headers.location).split('/').pop()!;
    await post(`/checks/${id}/run-now`);
    const jobs = (
      await ctx.db.query(
        'SELECT a.name FROM jobs j JOIN agents a ON a.id = j.agent_id WHERE j.check_id = $1',
        [id],
      )
    ).rows;
    assert.deepEqual(
      jobs.map((j) => j.name),
      ['second'],
    );
  });

  it('escapes user-supplied text everywhere', async () => {
    const r = await post('/checks', {
      name: '<script>alert(1)</script>',
      slug: 'xss',
      type: 'http',
      target: 'https://example.com/?a=<b>',
      interval_seconds: '60',
      timeout_seconds: '30',
      enabled: 'on',
      all_agents: 'on',
    });
    assert.equal(r.statusCode, 302);
    for (const u of ['/checks', String(r.headers.location), '/']) {
      const page = await get(u);
      assert.ok(!page.body.includes('<script>alert(1)'), `unescaped script on ${u}`);
    }
    assert.match((await get('/checks')).body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it('manages agents: token shown once, rotate invalidates the old token, disable and delete', async () => {
    const created = await post('/agents', { name: 'dallas-dc', site: 'Dallas' });
    assert.equal(created.statusCode, 200);
    const token = /syn_[A-Za-z0-9_-]{20,}/.exec(created.body)?.[0];
    assert.ok(token, 'token displayed');
    const stored = (await ctx.db.query(`SELECT token_hash FROM agents WHERE name = 'dallas-dc'`))
      .rows[0].token_hash;
    assert.notEqual(stored, token);
    assert.equal(stored.length, 64);
    const hb = (t: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/agent/heartbeat',
        headers: { authorization: `Bearer ${t}` },
        payload: { version: '1' },
      });
    assert.equal((await hb(token!)).statusCode, 200);

    assert.equal(
      (await post('/agents', { name: 'dallas-dc', site: 'again' })).statusCode,
      400,
      'duplicate name',
    );
    assert.equal((await post('/agents', { name: 'bad name!', site: '' })).statusCode, 400);

    const id = (await ctx.db.query(`SELECT id FROM agents WHERE name = 'dallas-dc'`)).rows[0].id;
    const rotated = await post(`/agents/${id}/rotate`);
    const token2 = /syn_[A-Za-z0-9_-]{20,}/.exec(rotated.body)?.[0];
    assert.ok(token2 && token2 !== token);
    assert.equal((await hb(token!)).statusCode, 401, 'old token revoked');
    assert.equal((await hb(token2!)).statusCode, 200);

    await post(`/agents/${id}/toggle`);
    const jobs = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: { authorization: `Bearer ${token2}` },
    });
    assert.equal(jobs.statusCode, 403);
    assert.match((await get('/agents')).body, /disabled/);
    await post(`/agents/${id}/delete`);
    assert.equal((await hb(token2!)).statusCode, 401);
  });

  it('read-only viewer can look but not change anything', async () => {
    for (const u of ['/', '/checks', '/agents', '/runs', '/alerts'])
      assert.equal((await get(u, VIEWER)).statusCode, 200, u);
    assert.doesNotMatch((await get('/checks', VIEWER)).body, /New check/);
    assert.doesNotMatch((await get('/agents', VIEWER)).body, /Create agent/);
    const before = (await ctx.db.query('SELECT count(*)::int AS n FROM checks')).rows[0].n;
    const r = await post(
      '/checks',
      { name: 'nope', type: 'http', target: 'https://a.test', interval_seconds: '60' },
      VIEWER,
    );
    assert.equal(r.statusCode, 403);
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM checks')).rows[0].n, before);
    assert.equal((await post('/agents', { name: 'sneaky' }, VIEWER)).statusCode, 403);
  });

  it('blocks cross-site form posts', async () => {
    const payload = enc({
      name: 'csrf',
      type: 'http',
      target: 'https://a.test',
      interval_seconds: '60',
      all_agents: 'on',
    });
    const evil = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form, origin: 'http://evil.example', host: 'cp.test' },
      payload,
    });
    assert.equal(evil.statusCode, 403);
    const site = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form, 'sec-fetch-site': 'cross-site' },
      payload,
    });
    assert.equal(site.statusCode, 403);
    const nullOrigin = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form, origin: 'null' },
      payload,
    });
    assert.equal(nullOrigin.statusCode, 403);
    const same = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: {
        ...ADMIN,
        ...form,
        origin: 'http://cp.test',
        host: 'cp.test',
        'sec-fetch-site': 'same-origin',
      },
      payload,
    });
    assert.equal(same.statusCode, 302);
  });

  it('serves run and artifact pages only for valid ids', async () => {
    assert.equal((await get('/runs/job-999999')).statusCode, 404);
    assert.equal((await get('/runs/..%2f..%2fetc')).statusCode, 404);
    assert.equal((await get('/artifacts/../../etc/passwd')).statusCode >= 400, true);
  });
});

describe('web UI (reverse-proxy SSO headers)', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp({ authMode: 'header', viewerGroup: 'vantageprobe-viewers' });
  });
  after(async () => {
    await ctx.close();
  });
  const viaProxy = { 'x-proxy-secret': 'proxy-secret-for-tests' };
  const get = (u: string, h: Record<string, string> = {}) =>
    ctx.app.inject({ method: 'GET', url: u, headers: { ...viaProxy, ...h } });

  it('needs the proxy headers', async () => {
    assert.equal((await get('/')).statusCode, 401);
  });
  it('refuses user headers that did not come through the proxy', async () => {
    const forged = { 'x-forwarded-user': 'mallory', 'x-forwarded-groups': 'vantageprobe-admins' };
    for (const secret of [undefined, '', 'wrong-secret', 'proxy-secret-for-test']) {
      const headers: Record<string, string> = { ...forged };
      if (secret !== undefined) headers['x-proxy-secret'] = secret;
      const r = await ctx.app.inject({ method: 'GET', url: '/settings', headers });
      assert.equal(r.statusCode, 401, `secret ${JSON.stringify(secret)}`);
    }
  });
  it('rejects users outside the configured groups', async () => {
    assert.equal(
      (await get('/', { 'x-forwarded-user': 'eve', 'x-forwarded-groups': 'randoms' })).statusCode,
      403,
    );
  });
  it('admin group may edit, viewer group is read-only', async () => {
    const admin = {
      ...viaProxy,
      'x-forwarded-user': 'ann',
      'x-forwarded-groups': 'vantageprobe-admins,staff',
    };
    const viewer = {
      ...viaProxy,
      'x-forwarded-user': 'vic',
      'x-forwarded-groups': 'vantageprobe-viewers',
    };
    const page = await get('/checks', admin);
    assert.equal(page.statusCode, 200);
    assertText(page.body, 'ann site admin');
    const body = enc({
      name: 'sso',
      type: 'http',
      target: 'https://a.test',
      interval_seconds: '60',
      all_agents: 'on',
    });
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/checks',
          headers: { ...admin, ...form },
          payload: body,
        })
      ).statusCode,
      302,
    );
    assert.equal((await get('/checks', viewer)).statusCode, 200);
    assertText((await get('/checks', viewer)).body, 'vic viewer');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/checks',
          headers: { ...viewer, ...form },
          payload: body,
        })
      ).statusCode,
      403,
    );
  });
  it('agent API still uses tokens, not SSO headers', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next',
      headers: {
        ...viaProxy,
        'x-forwarded-user': 'ann',
        'x-forwarded-groups': 'vantageprobe-admins',
      },
    });
    assert.equal(r.statusCode, 401);
  });
});

describe('web UI (SSO per-team roles)', () => {
  let ctx: Ctx;
  const via = { 'x-proxy-secret': 'proxy-secret-for-tests' };
  const as = (user: string, groups: string) => ({
    ...via,
    'x-forwarded-user': user,
    'x-forwarded-groups': groups,
  });
  before(async () => {
    ctx = await makeApp({
      authMode: 'header',
      teamGroupPrefix: 'vantageprobe:',
      viewerGroup: 'everyone-ro',
    });
    await ctx.db.query(
      `INSERT INTO orgs (slug, name) VALUES ('net-ops', 'Net Ops'), ('web', 'Web')`,
    );
  });
  after(async () => {
    await ctx.close();
  });
  const get = (u: string, h: Record<string, string>) =>
    ctx.app.inject({ method: 'GET', url: u, headers: h });
  let n = 0;
  const create = (h: Record<string, string>, org: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...h, cookie: `cs_org=${org}`, ...form },
      payload: enc({
        name: `c-${org}-${++n}`,
        type: 'http',
        target: 'https://a.test',
        interval_seconds: '60',
        all_agents: 'on',
      }),
    });

  it('gives a role in the named team only', async () => {
    const h = as('nina', 'staff,vantageprobe:net-ops:admin,vantageprobe:web:viewer');
    const page = await get('/checks', { ...h, cookie: 'cs_org=net-ops' });
    assertText(page.body, 'nina admin');
    assert.equal((await create(h, 'net-ops')).statusCode, 302); // admin in net-ops
    assert.equal((await create(h, 'web')).statusCode, 403); // viewer in web
    const web = await get('/checks', { ...h, cookie: 'cs_org=web' });
    assertText(web.body, 'nina viewer');
    // a team they have no group for is not even listed, and asking for it falls back to one they have
    const main = await get('/checks', { ...h, cookie: 'cs_org=main' });
    assert.ok(!/value="main"/.test(main.body) && !/Main<\/a>/.test(main.body));
    assert.doesNotMatch(main.body, /nina · admin[\s\S]*Team: Main/);
  });
  it('refuses people with no matching group', async () => {
    assert.equal(
      (await get('/checks', as('eve', 'staff,vantageprobe:other-team:admin'))).statusCode,
      403,
    );
    assert.equal((await get('/checks', as('eve', 'staff'))).statusCode, 403);
  });
  it('a site-wide viewer group can be raised for one team, and the site admin group still wins', async () => {
    const v = as('vic', 'everyone-ro,vantageprobe:web:admin');
    assert.equal((await create(v, 'web')).statusCode, 302);
    assert.equal((await create(v, 'net-ops')).statusCode, 403);
    const boss = as('root', 'vantageprobe-admins');
    assert.equal((await create(boss, 'net-ops')).statusCode, 302);
  });
});
