import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { RESTRICTED_OK } from '../src/ui';
import { sha256 } from '../src/auth';
import { assertText } from './dom';

const cookieOf = (r: { headers: Record<string, unknown> }) => {
  const raw = r.headers['set-cookie'];
  const arr = Array.isArray(raw) ? raw : [String(raw ?? '')];
  return arr
    .map((c) => String(c).split(';')[0])
    .filter((c) => !c.endsWith('='))
    .join('; ');
};

describe('access limited to groups of checks', () => {
  let ctx: TestCtx;
  let pat: Record<string, string>;
  let api: Record<string, string>;
  const ids: Record<string, string> = {};
  let patId: string;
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
  const get = (url: string, headers: Record<string, string> = pat) =>
    ctx.app.inject({ method: 'GET', url, headers });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Web home', slug: 'web-home', group_name: 'web' });
    await addCheckVia(ctx, { name: 'ERP api', slug: 'erp-api', group_name: 'erp' });
    await addCheckVia(ctx, { name: 'Loose', slug: 'loose' });
    for (const s of ['web-home', 'erp-api', 'loose'])
      ids[s] = (await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [s])).rows[0].id;
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    for (const s of ['web-home', 'erp-api', 'loose']) {
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, status, duration_ms) VALUES ($1,$1,now(),$2,$3,$4,'local','passed',100)`,
        [`job-${100 + ['web-home', 'erp-api', 'loose'].indexOf(s)}`, ids[s], org, s],
      );
      await ctx.db.query(
        `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,'TOTAL',100, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [`job-${100 + ['web-home', 'erp-api', 'loose'].indexOf(s)}`],
      );
    }
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 't', $2, 'admin', 'x')`,
      [org, sha256('cs_g')],
    );
    api = { authorization: 'Bearer cs_g' };
    await post('/settings/members/create', {
      username: 'pat',
      password: 'patpassword1',
      role: 'admin',
    });
    patId = (await ctx.db.query(`SELECT id FROM users WHERE username = 'pat'`)).rows[0].id;
    await post(`/settings/members/${patId}/groups`, { groups: 'web' });
    pat = {
      cookie: cookieOf(await post('/login', { username: 'pat', password: 'patpassword1' }, {})),
    };
  });
  after(async () => {
    await ctx.close();
  });

  it('knows which paths a limited member may open', () => {
    for (const p of [
      '/',
      '/checks',
      '/checks/abc',
      '/runs',
      '/dashboards',
      '/sla',
      '/artifacts/job-1/x.png',
      '/settings',
      '/ui/search',
    ])
      assert.ok(RESTRICTED_OK(p, 'GET'), p);
    for (const p of [
      '/alerts',
      '/slos',
      '/status-pages',
      '/variables',
      '/agents',
      '/tests',
      '/maintenance',
      '/audit',
      '/settings/tokens',
      '/settings/members/x/role',
      '/alerts/rules',
    ])
      assert.ok(!RESTRICTED_OK(p, 'GET'), p);
    assert.ok(!RESTRICTED_OK('/settings', 'POST'));
    assert.ok(RESTRICTED_OK('/settings/password', 'POST'));
  });

  it('shows only the checks and runs of their groups, everywhere', async () => {
    const list = (await get('/checks')).body;
    assert.match(list, /Web home/);
    assert.ok(!/ERP api/.test(list) && !/Loose/.test(list));
    assert.equal((await get(`/checks/${ids['erp-api']}`)).statusCode, 404);
    assert.equal((await get(`/checks/${ids.loose}`)).statusCode, 404);
    assert.equal((await get(`/checks/${ids['web-home']}`)).statusCode, 200);
    const runs = (await get('/runs?range=7d')).body;
    assert.match(runs, /web-home/);
    assert.ok(!/erp-api/.test(runs) && !/job-102/.test(runs));
    assertText(runs, '1 runs');
    const csv = (await get('/runs.csv')).body;
    assert.match(csv, /web-home/);
    assert.ok(!/erp-api|loose/.test(csv));
    assert.equal((await get('/runs/job-101')).statusCode, 404);
    assert.equal((await get('/runs/job-100')).statusCode, 200);
    assert.equal((await get('/artifacts/job-101/x.png')).statusCode, 404);
    const search = (await get('/ui/search')).body;
    assert.match(search, /web-home|Web home/);
    assert.ok(!/erp-api|ERP api/.test(search));
    const nav = (await get('/')).body;
    assert.ok(
      !/>Alerts</.test(nav) && !/>Status pages</.test(nav) && !/>SLOs</.test(nav),
      'the sidebar only offers what they can open',
    );
  });

  it('Explore answers about their groups’ checks only, and only from checks', async () => {
    const r = await get('/explore?measure=runs&by=check&range=24h');
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.body, /Your access is limited to some groups of checks/);
    assert.match(r.body, /web-home/);
    assert.ok(
      !/erp-api|>Loose</.test(r.body),
      'other groups’ checks are neither counted nor offered',
    );
    assert.ok(!/<optgroup label="Real users">/.test(r.body), 'only the checks’ measures');
    assert.ok(!/Add to a board/.test(r.body));
    const fitted = await get('/explore?measure=rum:lcp&range=24h');
    assert.equal(fitted.statusCode, 200);
    assert.match(fitted.body, /<option value="duration" selected>/);
    const csv = await get('/explore.csv?measure=runs&by=check&range=24h');
    assert.equal(csv.statusCode, 200);
    assert.ok(!/erp-api|loose/.test(csv.body));
  });

  it('blocks the team-wide pages and settings that expose other people’s data', async () => {
    for (const u of [
      '/alerts',
      '/slos',
      '/status-pages',
      '/variables',
      '/agents',
      '/tests',
      '/maintenance',
      '/audit',
    ])
      assert.equal((await get(u)).statusCode, 403, u);
    const s = await get('/settings');
    assert.equal(s.statusCode, 200);
    assert.ok(
      !/People in/.test(s.body) && !/API tokens for/.test(s.body) && !/Secrets for/.test(s.body),
      'only their own account',
    );
    assert.equal(
      (await post('/settings/members/' + patId + '/groups', { groups: '' }, pat)).statusCode,
      403,
    );
    assert.equal(
      (await post('/settings/tokens', { name: 'mine', role: 'admin' }, pat)).statusCode,
      403,
    );
  });

  it('lets them edit only inside their groups, and bulk actions only reach what they can see', async () => {
    const base = {
      type: 'http',
      target: 'https://x.test',
      interval_seconds: '60',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
    };
    assert.match(
      (await post('/checks', { ...base, name: 'Bad', group_name: 'erp' }, pat)).body,
      /manage checks in the group: web/,
    );
    assert.match(
      (await post('/checks', { ...base, name: 'No group' }, pat)).body,
      /manage checks in/,
    );
    assert.equal(
      (await post('/checks', { ...base, name: 'Mine', group_name: 'web' }, pat)).statusCode,
      302,
    );
    assert.equal(
      (
        await post(
          `/checks/${ids['erp-api']}`,
          { ...base, name: 'Hijacked', group_name: 'web' },
          pat,
        )
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await post(
          `/checks/${ids['web-home']}`,
          { ...base, name: 'Web home', group_name: 'erp' },
          pat,
        )
      ).statusCode,
      400,
      'cannot move a check out of their groups',
    );
    await post('/checks/bulk', { ids: [ids['erp-api'], ids['web-home']], do: 'pause' }, pat);
    assert.deepEqual(
      (
        await ctx.db.query(
          `SELECT slug, enabled FROM checks WHERE slug IN ('erp-api','web-home') ORDER BY slug`,
        )
      ).rows,
      [
        { slug: 'erp-api', enabled: true },
        { slug: 'web-home', enabled: false },
      ],
    );
    await post('/checks/bulk', { ids: [ids['erp-api']], do: 'delete' }, pat);
    assert.ok(
      (await ctx.db.query(`SELECT 1 FROM checks WHERE slug = 'erp-api'`)).rowCount,
      'a hidden check cannot be deleted',
    );
    assert.equal(
      (await ctx.db.query(`SELECT name FROM checks WHERE slug = 'erp-api'`)).rows[0].name,
      'ERP api',
    );
  });

  it('API tokens, admins and removing the limit are unaffected', async () => {
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/checks', headers: api })).json()
        .checks.length >= 3,
      true,
      'a token is team-wide',
    );
    assert.match((await get('/checks', ADMIN)).body, /ERP api/);
    assert.match(
      (await post(`/settings/members/${patId}/groups`, { groups: 'web, erp' })).headers
        .location as string,
      /ok=/,
    );
    const both = (await get('/checks')).body;
    assert.match(both, /ERP api/);
    assert.ok(!/Loose/.test(both));
    await post(`/settings/members/${patId}/groups`, { groups: '' });
    assert.match((await get('/checks')).body, /Loose/);
    assert.equal((await get('/alerts')).statusCode, 200, 'unrestricted again');
    assert.ok(
      (await ctx.db.query(`SELECT 1 FROM audit_log WHERE action = 'member.groups'`)).rowCount,
    );
  });
});
