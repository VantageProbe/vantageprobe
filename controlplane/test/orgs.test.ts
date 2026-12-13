import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, enc, form, makeApp, addCheckVia, type TestCtx } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { auditSettled } from '../src/audit';
import { assertHas, assertText } from './dom';

const cookieOf = (r: { headers: Record<string, unknown> }) => {
  const raw = r.headers['set-cookie'];
  const arr = Array.isArray(raw) ? raw : [String(raw ?? '')];
  return arr
    .map((c) => String(c).split(';')[0])
    .filter((c) => !c.endsWith('='))
    .join('; ');
};

describe('orgs, users and sign-in', () => {
  let ctx: TestCtx;
  let payId: string;
  let mainCheck: string;
  const as = (cookie: string) => ({ cookie });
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

  before(async () => {
    ctx = await makeApp();
    mainCheck = (await addCheckVia(ctx, { name: 'Main site', target: 'https://main.test' }))
      .split('/')
      .pop()!;
  });
  after(async () => {
    await ctx.close();
  });

  it('sends browsers to the sign-in page and keeps 401 for scripts', async () => {
    const page = await ctx.app.inject({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html' },
    });
    assert.equal(page.statusCode, 302);
    assert.equal(page.headers.location, '/login');
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/' })).statusCode, 401);
    assertHas((await ctx.app.inject({ method: 'GET', url: '/login' })).body, '[type="password"]');
  });

  it('admin creates a team and it gets its own empty workspace', async () => {
    const r = await post('/settings/orgs', { name: 'Payments Team' });
    assert.equal(r.statusCode, 302);
    payId = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'payments-team'`)).rows[0].id;
    const list = await get('/checks', { ...ADMIN, cookie: 'cs_org=payments-team' });
    assert.equal(list.statusCode, 200);
    assert.ok(!list.body.includes('Main site'), 'main org checks must not show up in the new team');
    assert.match((await get('/checks', ADMIN)).body, /Main site/);
  });

  it('creates local accounts, signs in with a session cookie and respects roles', async () => {
    const mk = (u: string, role: string, pw = 'correct-horse-9') =>
      post(
        '/settings/members/create',
        { username: u, password: pw, role },
        { ...ADMIN, cookie: 'cs_org=payments-team' },
      );
    assert.match(String((await mk('pat', 'admin', 'short1')).headers.location), /err=/); // weak password refused
    assert.match(String((await mk('pat', 'admin')).headers.location), /ok=/);
    assert.match(String((await mk('vic', 'viewer')).headers.location), /ok=/);

    const bad = await post('/login', { username: 'pat', password: 'nope' }, {});
    assert.equal(bad.statusCode, 401);
    const ok = await post('/login', { username: 'pat', password: 'correct-horse-9' }, {});
    assert.equal(ok.statusCode, 302);
    const pat = cookieOf(ok);
    assert.match(pat, /cs_session=/);
    const home = await get('/', as(pat));
    assert.equal(home.statusCode, 200);
    assertText(home.body, 'pat admin');
    assert.match(home.body, /Payments Team/);

    // pat belongs to Payments only: asking for Main through the cookie falls back to Payments, never leaks Main
    const sneaky = await get('/checks', as(pat + '; cs_org=main'));
    assert.ok(!sneaky.body.includes('Main site'));
    assert.equal((await get(`/checks/${mainCheck}`, as(pat))).statusCode, 404);
    assert.equal((await post(`/checks/${mainCheck}/delete`, {}, as(pat))).statusCode, 302);
    assert.equal(
      Number(
        (await ctx.db.query('SELECT count(*) AS n FROM checks WHERE id = $1', [mainCheck])).rows[0]
          .n,
      ),
      1,
      'cross-org delete must not work',
    );
    assert.equal((await post('/settings/orgs', { name: 'Hack' }, as(pat))).statusCode, 403);

    const vic = cookieOf(
      await post('/login', { username: 'vic', password: 'correct-horse-9' }, {}),
    );
    assert.equal((await get('/checks', as(vic))).statusCode, 200);
    assert.equal(
      (
        await post(
          '/checks',
          { name: 'v', type: 'http', target: 'https://v.test', interval_seconds: '60' },
          as(vic),
        )
      ).statusCode,
      403,
    );

    await post('/logout', {}, as(pat));
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/',
          headers: { ...as(pat), accept: 'text/html' },
        })
      ).statusCode,
      302,
      'session ended',
    );
  });

  it('keeps checks, agents, alerts and maintenance apart per team', async () => {
    const H = { ...ADMIN, cookie: 'cs_org=payments-team' };
    await post('/agents', { name: 'pay-agent', site: 'Austin' }, H);
    await post(
      '/alerts/channels',
      { name: 'pay-slack', kind: 'slack', url: 'https://hooks.test/x' },
      H,
    );
    await post(
      '/maintenance',
      { name: 'pay window', duration_minutes: '30', start_now: 'on', tz_offset: '0' },
      H,
    );
    const counts = async (t: string, org: string) =>
      Number(
        (await ctx.db.query(`SELECT count(*) AS n FROM ${t} WHERE org_id = $1`, [org])).rows[0].n,
      );
    assert.equal(await counts('agents', payId), 1);
    assert.equal(await counts('alert_channels', payId), 1);
    assert.equal(await counts('maintenance_windows', payId), 1);
    assert.ok(!(await get('/agents', ADMIN)).body.includes('pay-agent'));
    assert.ok(!(await get('/alerts', ADMIN)).body.includes('pay-slack'));
    assert.ok(!(await get('/maintenance', ADMIN)).body.includes('pay window'));
    assert.match((await get('/agents', H)).body, /pay-agent/);
    // the same slug can exist in both teams
    const r = await post(
      '/checks',
      {
        name: 'Main site',
        type: 'http',
        target: 'https://pay.test',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
      },
      H,
    );
    assert.equal(r.statusCode, 302);
  });

  it('only schedules a check on agents of its own team', async () => {
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    await ctx.db.query('DELETE FROM jobs');
    await scheduleTick(ctx.db);
    const rows = (
      await ctx.db
        .query(`SELECT a.name AS agent, ao.slug AS agent_org, co.slug AS check_org FROM jobs j JOIN agents a ON a.id = j.agent_id
      JOIN checks c ON c.id = j.check_id JOIN orgs ao ON ao.id = a.org_id JOIN orgs co ON co.id = c.org_id`)
    ).rows;
    assert.ok(rows.length >= 2);
    for (const r of rows)
      assert.equal(r.agent_org, r.check_org, `${r.agent} ran a check from another team`);
    assert.ok(rows.some((r) => r.agent === 'pay-agent'));
  });

  it('serves each team its own tests code to its agents', async () => {
    await ctx.db.query(`UPDATE agents SET token_hash = $1 WHERE name = 'pay-agent'`, [
      sha256('tok-pay'),
    ]);
    const H = { ...ADMIN, cookie: 'cs_org=payments-team' };
    const main0 = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/tests',
      headers: { authorization: 'Bearer syn_testtoken_local' },
    });
    const pay0 = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/tests',
      headers: { authorization: 'Bearer tok-pay' },
    });
    assert.equal(main0.statusCode, 200);
    assert.equal(pay0.statusCode, 200);
    assert.equal((await post('/tests/new', { path: 'pay.spec.ts' }, H)).statusCode, 302);
    const file = 'pay.spec.ts';
    const r = await post(
      '/tests/save',
      {
        path: file,
        content: '// payments only\nexport {};\n',
        do: 'deploy',
        message: 'pay change',
      },
      H,
    );
    assert.equal(r.statusCode, 200);
    const main1 = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/tests',
      headers: { authorization: 'Bearer syn_testtoken_local' },
    });
    const pay1 = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/tests',
      headers: { authorization: 'Bearer tok-pay' },
    });
    assert.equal(main1.headers.etag, main0.headers.etag, 'main team code unchanged');
    assert.notEqual(pay1.headers.etag, pay0.headers.etag, 'payments code changed');
    assert.ok(!(await get('/tests', ADMIN)).body.includes('payments only'));
  });

  it('team admins manage people but cannot touch other teams or lock themselves out', async () => {
    const H = { ...ADMIN, cookie: 'cs_org=payments-team' };
    const pat = (await ctx.db.query(`SELECT id FROM users WHERE username = 'pat'`)).rows[0].id;
    const vic = (await ctx.db.query(`SELECT id FROM users WHERE username = 'vic'`)).rows[0].id;
    // add an existing person from elsewhere by username, then reset is refused because they also belong to Main
    await post('/settings/members/add', { username: 'viewer', role: 'viewer' }, H); // built-in viewer account is created on first sign-in only
    const tpat = cookieOf(
      await post('/login', { username: 'pat', password: 'correct-horse-9' }, {}),
    );
    await ctx.db.query(
      `INSERT INTO org_members (org_id, user_id, role) SELECT id, $1, 'viewer' FROM orgs WHERE slug = 'main'`,
      [vic],
    );
    assert.match(
      String(
        (await post(`/settings/users/${vic}/password`, { password: 'another-pass-77' }, as(tpat)))
          .headers.location,
      ),
      /err=.*alone/,
    );
    await ctx.db.query(
      `DELETE FROM org_members WHERE user_id = $1 AND org_id = (SELECT id FROM orgs WHERE slug = 'main')`,
      [vic],
    );
    assert.match(
      String(
        (await post(`/settings/users/${vic}/password`, { password: 'another-pass-77' }, as(tpat)))
          .headers.location,
      ),
      /ok=/,
    );
    assert.equal(
      (await post('/login', { username: 'vic', password: 'another-pass-77' }, {})).statusCode,
      302,
    );
    assert.match(
      String((await post(`/settings/members/${pat}/remove`, {}, as(tpat))).headers.location),
      /err=.*admin/,
    );
    assert.match(
      String(
        (await post(`/settings/members/${pat}/role`, { role: 'viewer' }, as(tpat))).headers
          .location,
      ),
      /err=.*admin/,
    );
  });

  it('lets the built-in admin and viewer sign in through the form', async () => {
    const a = await post('/login', { username: 'admin', password: 'adminpass1' }, {});
    assert.equal(a.statusCode, 302);
    const home = await get('/', as(cookieOf(a)));
    assertText(home.body, 'admin site admin');
    assertHas(home.body, 'details.pop[id="ws"]', undefined, 'site admin sees the team switcher');
    assertHas(
      home.body,
      '[name="org"][value="main"]',
      undefined,
      'and can pick a team without scripts',
    );
    const v = await post('/login', { username: 'viewer', password: 'viewerpass1' }, {});
    assert.equal(v.statusCode, 302);
    assert.equal((await post('/checks', { name: 'n' }, as(cookieOf(v)))).statusCode, 403);
    assert.equal((await get('/', VIEWER)).statusCode, 200);
  });

  it('rate-limits repeated wrong passwords', async () => {
    let last = 0;
    for (let i = 0; i < 8; i++)
      last = (await post('/login', { username: 'ghost', password: 'x' + i }, {})).statusCode;
    assert.equal(last, 429);
  });

  it("keeps evidence files private to the run's team", async () => {
    const uid = 'job-9999';
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, job_id, agent_id, agent_site, test_id, test_name, status)
      SELECT $1, $1, now(), c.id, (SELECT id FROM agents WHERE name = 'pay-agent'), 9999, 'pay-agent', 'Austin', c.slug, c.name, 'passed' FROM checks c WHERE c.org_id = $2 LIMIT 1`,
      [uid, payId],
    );
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.mkdirSync(path.join(ctx.cfg.artifactDir, uid), { recursive: true });
    fs.writeFileSync(path.join(ctx.cfg.artifactDir, uid, 'a.txt'), 'secret');
    assert.equal(
      (await get(`/artifacts/${uid}/a.txt`, { ...ADMIN, cookie: 'cs_org=payments-team' }))
        .statusCode,
      200,
    );
    assert.equal((await get(`/artifacts/${uid}/a.txt`, ADMIN)).statusCode, 404);
    assert.equal((await get(`/runs/${uid}`, ADMIN)).statusCode, 404);
  });
});

describe('audit log', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const H = { ...ADMIN };
  it('records changes with who, what and which team, and never passwords', async () => {
    await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...H, ...form },
      payload: enc({
        name: 'Audited',
        type: 'http',
        target: 'https://a.test',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'audited'`)).rows[0].id;
    await ctx.app.inject({
      method: 'POST',
      url: `/checks/${id}/delete`,
      headers: { ...H, ...form },
      payload: '',
    });
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/members/create',
      headers: { ...H, ...form },
      payload: enc({ username: 'zed', password: 'secret-pass-123', role: 'viewer' }),
    });
    await ctx.app.inject({
      method: 'POST',
      url: '/login',
      headers: form,
      payload: enc({ username: 'nobody', password: 'wrong-wrong-1' }),
    });
    // events are written just after the response, so wait until the last one has landed
    for (
      let i = 0;
      i < 100 &&
      !(await ctx.db.query(`SELECT 1 FROM audit_log WHERE action = 'login.failed'`)).rowCount;
      i++
    )
      await new Promise((r) => setTimeout(r, 50));
    const rows = (
      await ctx.db.query(
        'SELECT actor, action, target, detail, org_name FROM audit_log ORDER BY id',
      )
    ).rows;
    const acts = rows.map((r) => r.action);
    assert.deepEqual(
      acts.filter((a) => a.startsWith('check')),
      ['check.create', 'check.delete'],
    );
    assert.equal(
      rows.find((r) => r.action === 'check.delete')?.target,
      'Audited',
      'name is kept even though the check is gone',
    );
    assert.equal(rows.find((r) => r.action === 'check.create')?.org_name, 'Main');
    assert.ok(acts.includes('member.create_account') && acts.includes('login.failed'));
    assert.ok(!JSON.stringify(rows).includes('secret-pass-123'));
    const page = await ctx.app.inject({ method: 'GET', url: '/audit', headers: H });
    assert.match(page.body, /check\.delete/);
    assert.match(page.body, /Audited/);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/audit', headers: VIEWER })).statusCode,
      403,
    );
    const csv = await ctx.app.inject({ method: 'GET', url: '/audit.csv', headers: H });
    assert.match(csv.headers['content-type'] as string, /csv/);
    assert.match(csv.body, /check\.create/);
  });
  it('does not log refused or failed requests', async () => {
    await new Promise((r) => setTimeout(r, 30));
    await auditSettled(); // let the previous test's events finish landing
    const before = Number((await ctx.db.query('SELECT count(*) AS n FROM audit_log')).rows[0].n);
    await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...H, ...form },
      payload: enc({ name: '', type: 'http' }),
    });
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/members/create',
      headers: { ...H, ...form },
      payload: enc({ username: 'q', password: 'short', role: 'viewer' }),
    });
    await new Promise((r) => setTimeout(r, 30));
    await auditSettled();
    assert.equal(
      Number((await ctx.db.query('SELECT count(*) AS n FROM audit_log')).rows[0].n),
      before,
    );
  });
});

describe('deleting a team', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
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
  it('asks for the name, removes everything the team owned, and leaves other teams alone', async () => {
    await post('/settings/orgs', { name: 'Temp Team' });
    const H = { ...ADMIN, cookie: 'cs_org=temp-team' };
    await post('/agents', { name: 'temp-agent', site: 'X' }, H);
    await post(
      '/checks',
      {
        name: 'Temp check',
        type: 'http',
        target: 'https://t.test',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
      },
      H,
    );
    await post('/tests/new', { path: 't.spec.ts' }, H);
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'temp-team'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, job_id, agent_id, agent_site, test_id, test_name, status)
      SELECT 'job-777', 'job-777', now(), c.id, (SELECT id FROM agents WHERE org_id = $1), 777, 'temp-agent', 'X', c.slug, c.name, 'passed' FROM checks c WHERE c.org_id = $1`,
      [org],
    );
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.mkdirSync(path.join(ctx.cfg.artifactDir, 'job-777'));
    fs.writeFileSync(path.join(ctx.cfg.artifactDir, 'job-777', 'x.txt'), 'x');
    const dir = `${ctx.cfg.testsDir.replace(/[\\/]+$/, '')}.orgs/temp-team`;
    assert.ok(fs.existsSync(dir));

    assert.equal(
      (
        await post('/settings/orgs/temp-team/delete', { confirm: 'Temp' })
      ).headers.location?.includes('err='),
      true,
      'wrong confirmation is refused',
    );
    assert.equal(
      Number(
        (await ctx.db.query('SELECT count(*) AS n FROM orgs WHERE slug = $1', ['temp-team']))
          .rows[0].n,
      ),
      1,
    );
    // a team admin who is not a site admin cannot delete
    await post(
      '/settings/members/create',
      { username: 'tina', password: 'tina-pass-12345', role: 'admin' },
      H,
    );
    const tina = cookieOf(
      await post('/login', { username: 'tina', password: 'tina-pass-12345' }, {}),
    );
    assert.equal(
      (await post('/settings/orgs/temp-team/delete', { confirm: 'Temp Team' }, { cookie: tina }))
        .statusCode,
      403,
    );

    assert.match(
      String(
        (await post('/settings/orgs/temp-team/delete', { confirm: 'Temp Team' })).headers.location,
      ),
      /ok=/,
    );
    for (const t of ['agents', 'checks', 'runs', 'org_members', 'alert_events']) {
      assert.equal(
        Number(
          (
            await ctx.db.query(
              `SELECT count(*) AS n FROM ${t} WHERE ${t === 'org_members' ? 'org_id' : 'org_id'} = $1`,
              [org],
            )
          ).rows[0].n,
        ),
        0,
        t,
      );
    }
    assert.ok(!fs.existsSync(path.join(ctx.cfg.artifactDir, 'job-777')), 'evidence files removed');
    assert.ok(!fs.existsSync(dir), 'tests code removed');
    assert.equal(
      Number(
        (await ctx.db.query('SELECT count(*) AS n FROM users WHERE username = $1', ['tina']))
          .rows[0].n,
      ),
      1,
      'people accounts survive',
    );
    assert.match(
      decodeURIComponent(
        String((await post('/settings/orgs/main/delete', { confirm: 'Main' })).headers.location),
      ),
      /err=.*only team/,
    );
  });
});

describe('API tokens and the org REST API', () => {
  let ctx: TestCtx;
  let admin = '';
  let viewer = '';
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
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
  const api = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    token: string,
    payload?: unknown,
  ) =>
    ctx.app.inject({
      method,
      url: `/api/v1/org${url}`,
      headers: { authorization: `Bearer ${token}` },
      payload: payload as never,
    });
  const mk = async (name: string, role: string, org?: string) => {
    const r = await post(
      '/settings/tokens',
      { name, role },
      org ? { ...ADMIN, cookie: `cs_org=${org}` } : ADMIN,
    );
    return /cs_[A-Za-z0-9_-]{20,}/.exec(r.body)![0];
  };

  it('creates tokens that are shown once and stored hashed', async () => {
    admin = await mk('ci', 'admin');
    viewer = await mk('dash', 'viewer');
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM api_tokens WHERE token_hash = $1`, [
          admin,
        ])
      ).rows[0].n,
      0,
      'plain token is not stored',
    );
    assert.ok(
      !(await ctx.app.inject({ method: 'GET', url: '/settings', headers: ADMIN })).body.includes(
        admin,
      ),
    );
    assert.deepEqual((await api('GET', '/whoami', admin)).json(), {
      team: 'main',
      token: 'ci',
      role: 'admin',
    });
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/checks' })).statusCode,
      401,
    );
    assert.equal((await api('GET', '/checks', 'cs_bogus')).statusCode, 401);
  });

  it('creates, reads, updates, runs, pauses and deletes checks with the same validation as the form', async () => {
    const bad = await api('POST', '/checks', admin, {
      name: 'x',
      type: 'http',
      target: 'nope',
      interval_seconds: 60,
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /http\(s\) URL/);
    const body = {
      name: 'API made',
      type: 'api',
      target: 'https://a.test',
      interval_seconds: 60,
      group: 'CI',
      config: {
        retries: 1,
        steps: [{ name: 's1', url: 'https://a.test/h', assert: ['status = 200'] }],
      },
    };
    const created = await api('POST', '/checks', admin, body);
    assert.equal(created.statusCode, 201);
    const id = created.json().id;
    const got = (await api('GET', `/checks/${id}`, viewer)).json();
    assert.equal(got.slug, 'api-made');
    assert.equal(got.group, 'CI');
    assert.equal(got.config.steps[0].assertions[0].op, '=');
    assert.equal(got.config.steps_text, undefined);
    assert.equal(
      (await api('PUT', `/checks/${id}`, admin, { ...body, interval_seconds: 120 })).statusCode,
      200,
    );
    assert.equal((await api('GET', `/checks/${id}`, admin)).json().interval_seconds, 120);
    assert.deepEqual(
      (await api('POST', `/checks/${id}/enabled`, admin, { enabled: false })).json(),
      { id, enabled: false },
    );
    assert.equal(
      (await api('POST', `/checks/${id}/enabled`, admin, { enabled: 'no' })).statusCode,
      400,
    );
    await api('POST', `/checks/${id}/enabled`, admin, { enabled: true });
    await ctx.db.query(`UPDATE agents SET last_seen = now(), browser = true`);
    assert.equal((await api('POST', `/checks/${id}/run`, admin)).statusCode, 202);
    assert.ok(
      Number(
        (await ctx.db.query('SELECT count(*) AS n FROM jobs WHERE check_id = $1', [id])).rows[0].n,
      ) >= 1,
    );
    const list = (await api('GET', '/checks', viewer)).json().checks;
    assert.ok(list.some((c: { id: string }) => c.id === id));
    assert.equal((await api('GET', `/checks/${id}/results`, viewer)).json().results.length, 0);
    assert.equal((await api('DELETE', `/checks/${id}`, admin)).statusCode, 204);
    assert.equal((await api('GET', `/checks/${id}`, admin)).statusCode, 404);
  });

  it('read-only tokens cannot change anything', async () => {
    assert.equal((await api('POST', '/checks', viewer, { name: 'v' })).statusCode, 403);
    assert.equal((await api('POST', '/tests/deploy', viewer, {})).statusCode, 403);
  });

  it('a token only reaches its own team, and revoking works', async () => {
    await post('/settings/orgs', { name: 'Other Team' });
    const other = await mk('other-ci', 'admin', 'other-team');
    const mainId = (
      await api('POST', '/checks', admin, {
        name: 'Mine',
        type: 'http',
        target: 'https://m.test',
        interval_seconds: 60,
      })
    ).json().id;
    assert.equal((await api('GET', `/checks/${mainId}`, other)).statusCode, 404);
    assert.equal((await api('DELETE', `/checks/${mainId}`, other)).statusCode, 404);
    assert.equal((await api('GET', '/checks', other)).json().checks.length, 0);
    assert.equal((await api('GET', '/agents', other)).json().agents.length, 0);
    const id = (await ctx.db.query(`SELECT id FROM api_tokens WHERE name = 'dash'`)).rows[0].id;
    await post(`/settings/tokens/${id}/delete`, {});
    assert.equal((await api('GET', '/checks', viewer)).statusCode, 401);
  });

  it('deploys tests code from CI and records api changes in the audit log', async () => {
    assert.equal(
      (
        await api('PUT', '/tests/file', admin, {
          path: 'ci.spec.ts',
          content: '// from ci\nexport {};\n',
        })
      ).statusCode,
      200,
    );
    const d = await api('POST', '/tests/deploy', admin, { message: 'ci deploy' });
    assert.equal(d.statusCode, 200);
    assert.equal(d.json().changed, true);
    assert.ok(
      (await api('GET', '/tests/files', admin))
        .json()
        .files.some((f: { path: string }) => f.path === 'ci.spec.ts'),
    );
    let log: { actor: string; action: string }[] = [];
    for (let i = 0; i < 40; i++) {
      // the audit row is written just after the response, so give it a moment
      log = (
        await ctx.db.query(
          `SELECT actor, action FROM audit_log WHERE actor LIKE 'token:%' ORDER BY id`,
        )
      ).rows;
      if (log.some((r) => r.actor === 'token:ci' && r.action.startsWith('api.post /tests/deploy')))
        break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(
      log.some((r) => r.actor === 'token:ci' && r.action.startsWith('api.post /tests/deploy')),
    );
  });
});

describe('email invites and password reset', () => {
  let ctx: TestCtx;
  const sent: { to: string; subject: string; text: string }[] = [];
  before(async () => {
    ctx = await makeApp(
      { publicUrl: 'https://sentinel.corp', smtpUrl: 'smtp://unused' },
      undefined,
      async (m) => {
        if (m.to.startsWith('fail@')) throw new Error('relay refused');
        sent.push(m);
      },
    );
  });
  after(async () => {
    await ctx.close();
  });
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
  const linkIn = () =>
    /https:\/\/sentinel\.corp(\/reset\/[A-Za-z0-9_-]+)/.exec(sent[sent.length - 1].text)![1];

  it('without email set up, shows the invite link to the admin instead of sending', async () => {
    const r = await post('/settings/members/create', {
      username: 'ina',
      role: 'viewer',
      email: '',
    });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /\/reset\/[A-Za-z0-9_-]+/);
    assert.match(r.body, /nothing was sent/);
    const token = /\/reset\/([A-Za-z0-9_-]+)/.exec(r.body)![1];
    assert.equal(
      (await post('/login', { username: 'ina', password: '' }, {})).statusCode,
      401,
      'no password until the link is used',
    );
    const form1 = await ctx.app.inject({ method: 'GET', url: `/reset/${token}` });
    assert.equal(form1.statusCode, 200);
    assert.match(form1.body, /For ina/);
    assert.equal(
      (await post(`/reset/${token}`, { password: 'weak', again: 'weak' }, {})).statusCode,
      400,
    );
    assert.match(
      (
        await post(
          `/reset/${token}`,
          { password: 'long-enough-pw-1', again: 'different-pw-22' },
          {},
        )
      ).body,
      /differ/,
    );
    const ok = await post(
      `/reset/${token}`,
      { password: 'long-enough-pw-1', again: 'long-enough-pw-1' },
      {},
    );
    assert.equal(ok.statusCode, 302);
    assert.equal(ok.headers.location, '/login?msg=password-set');
    assert.equal(
      (await post('/login', { username: 'ina', password: 'long-enough-pw-1' }, {})).statusCode,
      302,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/reset/${token}` })).statusCode,
      410,
      'a link works once',
    );
    assert.equal(
      Number((await ctx.db.query('SELECT count(*) AS n FROM password_tokens')).rows[0].n),
      0,
    );
  });

  it('emails an invite with a link built from PUBLIC_URL, and the person sets their own password', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/settings/members/create',
      headers: { ...ADMIN, ...form, host: 'evil.example' },
      payload: enc({ username: 'mia', role: 'admin', email: 'mia@corp.test' }),
    });
    assert.match(decodeURIComponent(String(r.headers.location)), /ok=Email sent to mia@corp\.test/);
    const mail = sent[sent.length - 1];
    assert.equal(mail.to, 'mia@corp.test');
    assert.match(mail.subject, /invited/);
    assert.ok(!mail.text.includes('evil.example'));
    assert.match(mail.text, /72 hours/);
    const path = linkIn();
    assert.equal(
      (await post(path, { password: 'mia-new-pass-77', again: 'mia-new-pass-77' }, {})).statusCode,
      302,
    );
    assert.equal(
      (await post('/login', { username: 'mia', password: 'mia-new-pass-77' }, {})).statusCode,
      302,
    );
    assert.ok(
      (
        await ctx.db.query(
          `SELECT 1 FROM audit_log WHERE action = 'password.set_from_invite' AND actor = 'mia'`,
        )
      ).rowCount,
    );
  });

  it('rejects expired links', async () => {
    const mia = (await ctx.db.query(`SELECT id FROM users WHERE username = 'mia'`)).rows[0].id;
    await post(`/settings/members/${mia}/invite`, {});
    const path = linkIn();
    await ctx.db.query(`UPDATE password_tokens SET expires_at = now() - interval '1 minute'`);
    assert.equal((await ctx.app.inject({ method: 'GET', url: path })).statusCode, 410);
    assert.equal(
      (await post(path, { password: 'mia-other-pass-1', again: 'mia-other-pass-1' }, {}))
        .statusCode,
      410,
    );
  });

  it('forgot password: same answer for everyone, mail only for real accounts with an email', async () => {
    const n0 = sent.length;
    const unknown = await post('/forgot', { q: 'nobody-here' }, {});
    const known = await post('/forgot', { q: 'MIA@corp.test' }, {});
    assert.equal(unknown.statusCode, 200);
    assert.equal(unknown.body, known.body, 'responses are identical');
    assert.equal(sent.length, n0 + 1);
    assert.match(sent[n0].subject, /Reset/);
    assert.match(sent[n0].text, /expires in 1 hour/);
    await post(linkIn(), { password: 'mia-reset-pass-99', again: 'mia-reset-pass-99' }, {});
    assert.equal(
      (await post('/login', { username: 'mia', password: 'mia-reset-pass-99' }, {})).statusCode,
      302,
    );
    await ctx.db.query(`UPDATE users SET disabled = true WHERE username = 'mia'`);
    await post('/forgot', { q: 'mia' }, {});
    assert.equal(sent.length, n0 + 1, 'disabled accounts get nothing');
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/login' })).body,
      /Forgot your password/,
    );
  });

  it('reports a failing mail relay and keeps the account', async () => {
    const r = await post('/settings/members/create', {
      username: 'fay',
      role: 'viewer',
      email: 'fail@corp.test',
    });
    assert.match(
      decodeURIComponent(String(r.headers.location)),
      /err=Could not send the email: relay refused/,
    );
    assert.equal(
      Number(
        (await ctx.db.query(`SELECT count(*) AS n FROM users WHERE username = 'fay'`)).rows[0].n,
      ),
      1,
    );
  });

  it('lets people save their own email and refuses duplicates', async () => {
    const mia = (await ctx.db.query(`SELECT id FROM users WHERE username = 'mia'`)).rows[0].id;
    await ctx.db.query(`UPDATE users SET disabled = false WHERE id = $1`, [mia]);
    const s = cookieOf(
      await post('/login', { username: 'mia', password: 'mia-reset-pass-99' }, {}),
    );
    assert.match(
      String(
        (await post('/settings/email', { email: 'mia2@corp.test' }, { cookie: s })).headers
          .location,
      ),
      /ok=/,
    );
    assert.match(
      decodeURIComponent(
        String(
          (await post('/settings/email', { email: 'fail@corp.test' }, { cookie: s })).headers
            .location,
        ),
      ),
      /already uses/,
    );
    assert.match(
      decodeURIComponent(
        String(
          (await post('/settings/email', { email: 'not-an-email' }, { cookie: s })).headers
            .location,
        ),
      ),
      /does not look right/,
    );
  });

  it('turns the flow off cleanly when email is not configured', async () => {
    const plain = await makeApp();
    try {
      assert.equal(
        (await plain.app.inject({ method: 'GET', url: '/forgot' })).headers.location,
        '/login',
      );
      assert.ok(
        !(await plain.app.inject({ method: 'GET', url: '/login' })).body.includes(
          'Forgot your password',
        ),
      );
    } finally {
      await plain.close();
    }
  });
});
