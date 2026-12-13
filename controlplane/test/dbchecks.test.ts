import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas } from './dom';

describe('domain expiry and database checks', () => {
  let ctx: TestCtx;
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const make = (fields: Record<string, string>) =>
    post('/checks', {
      interval_seconds: '300',
      timeout_seconds: '30',
      enabled: 'on',
      scope: 'all',
      ...fields,
    });
  const cfgOf = async (slug: string) =>
    (await ctx.db.query('SELECT config, target FROM checks WHERE slug = $1', [slug])).rows[0];
  before(async () => {
    ctx = await makeApp();
    await post('/settings/secrets', { name: 'DB_PASSWORD', value: 'x' }).catch(() => undefined);
  });
  after(async () => {
    await ctx.close();
  });

  it('offers every new type in the form with its own options, and explains the target', async () => {
    const page = (await get('/checks/new')).body;
    for (const [t, label] of Object.entries({
      domain: 'Domain expiry',
      postgres: 'PostgreSQL',
      mysql: 'MySQL',
      redis: 'Redis',
      mongodb: 'MongoDB',
      heartbeat: 'Heartbeat',
    }))
      assert.match(page, new RegExp(`<option value="${t}"[^>]*>${label}</option>`), t);
    for (const name of [
      'cfg_warn_days',
      'cfg_rdap_server',
      'cfg_username',
      'cfg_password',
      'cfg_tls',
      'cfg_database',
      'cfg_query',
      'cfg_expect',
      'cfg_command',
    ])
      assert.match(page, new RegExp(`name="${name}"`), name);
    assertHas(page, '[data-for="postgres mysql redis mongodb"]');
  });

  it('saves a domain check with its warning period', async () => {
    const r = await make({
      name: 'Main domain',
      slug: 'dom',
      type: 'domain',
      target: 'example.com',
      cfg_warn_days: '45',
    });
    assert.equal(r.statusCode, 302, r.body);
    const c = await cfgOf('dom');
    assert.equal(c.target, 'example.com');
    assert.equal(c.config.warn_days, 45);
    for (const [target, re] of [
      ['https://example.com', /domain name such as example\.com/],
      ['example', /domain name/],
      ['exa mple.com', /domain name/],
    ] as const) {
      const bad = await make({
        name: 'x' + target.length,
        slug: 'x' + target.length,
        type: 'domain',
        target,
      });
      assert.equal(bad.statusCode, 400);
      assert.match(bad.body, re);
    }
    assert.match(
      (
        await make({
          name: 'w',
          slug: 'w',
          type: 'domain',
          target: 'example.com',
          cfg_warn_days: '9999',
        })
      ).body,
      /0 to 3650/,
    );
    assert.match(
      (
        await make({
          name: 'r',
          slug: 'r',
          type: 'domain',
          target: 'example.com',
          cfg_rdap_server: 'ftp://nope',
        })
      ).body,
      /http\(s\)/,
    );
  });

  it('saves database checks with secrets for the credentials, and refuses mistakes', async () => {
    assert.equal(
      (
        await make({
          name: 'PG',
          slug: 'pg',
          type: 'postgres',
          target: 'db.example.com:5432',
          cfg_username: 'monitor',
          cfg_password: '{{secret.DB_PASSWORD}}',
          cfg_database: 'app',
          cfg_query: 'SELECT count(*) FROM orders',
          cfg_expect: '0',
          cfg_tls: 'require',
        })
      ).statusCode,
      302,
    );
    const pg = await cfgOf('pg');
    assert.deepEqual(
      [pg.config.username, pg.config.password, pg.config.database, pg.config.query, pg.config.tls],
      ['monitor', '{{secret.DB_PASSWORD}}', 'app', 'SELECT count(*) FROM orders', 'require'],
    );
    assert.equal(
      (
        await make({
          name: 'MY',
          slug: 'my',
          type: 'mysql',
          target: 'mysql.internal',
          cfg_username: 'monitor',
          cfg_password: '{{secret.DB_PASSWORD}}',
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (
        await make({
          name: 'RD',
          slug: 'rd',
          type: 'redis',
          target: 'cache:6379',
          cfg_password: '{{secret.DB_PASSWORD}}',
          cfg_database: '2',
          cfg_command: 'GET health',
          cfg_expect: 'ok',
        })
      ).statusCode,
      302,
    );
    const rd = await cfgOf('rd');
    assert.deepEqual(
      [rd.config.database, rd.config.command, rd.config.expect],
      [2, 'GET health', 'ok'],
    );
    assert.equal(
      (await make({ name: 'MO', slug: 'mo', type: 'mongodb', target: 'mongo.internal:27017' }))
        .statusCode,
      302,
    );
    const unknown = await make({
      name: 'U',
      slug: 'u',
      type: 'postgres',
      target: 'db',
      cfg_password: '{{secret.NOPE}}',
    });
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.body, /Unknown secret: NOPE/);
    assert.match(
      (await make({ name: 'T', slug: 't', type: 'postgres', target: 'db', cfg_tls: 'maybe' })).body,
      /off, require or verify/,
    );
    assert.match(
      (await make({ name: 'H', slug: 'h', type: 'redis', target: 'http://cache' })).body,
      /host name or IP/,
    );
    assert.match(
      (await make({ name: 'D', slug: 'd', type: 'redis', target: 'cache', cfg_database: '300' }))
        .body,
      /0 to 255/,
    );
    assert.match(
      (await make({ name: 'P', slug: 'p', type: 'mysql', target: 'db', cfg_password: 'pw' })).body,
      /needs a username/,
    );
  });

  it('shows what each kind of run found', async () => {
    const run = async (slug: string, data: Record<string, unknown>) => {
      await runCheck(ctx, slug, { data });
      const id = (await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [slug])).rows[0].id;
      return (await get(`/checks/${id}`)).body;
    };
    const dom = await run('dom', {
      domain: 'example.com',
      expires_at: new Date(Date.now() + 20 * 86400_000).toISOString(),
      days_left: 19,
      warn_days: 45,
      registrar: 'Example Registrar, Inc.',
      status: ['client transfer prohibited'],
      nameservers: ['ns1.example.net'],
    });
    assertHas(dom, 'h2', 'Domain');
    assert.match(dom, /in 19 days/);
    assert.match(dom, /Example Registrar, Inc\./);
    assert.match(dom, /ns1\.example\.net/);
    const pg = await run('pg', {
      server_version: '16.2',
      database: 'app',
      user: 'monitor',
      query: 'SELECT count(*) FROM orders',
      answer: '0',
    });
    assertHas(pg, 'h2', 'PostgreSQL');
    assert.match(pg, /16\.2/);
    assert.match(pg, /SELECT count\(\*\) FROM orders/);
    const my = await run('my', {
      server_version: '8.0.46',
      login_method: 'caching_sha2_password',
      answer: '1',
    });
    assert.match(my, /MySQL \/ MariaDB/);
    assert.match(my, /caching_sha2_password/);
    const rd = await run('rd', {
      redis_version: '7.2.4',
      role: 'master',
      uptime_in_seconds: 7200,
      connected_clients: 12,
      used_memory: 5242880,
      answer: 'ok',
    });
    assertHas(rd, 'h2', 'Redis');
    assert.match(rd, /7\.2\.4/);
    assert.match(rd, /2 hours/);
    assert.match(rd, /5\.0 MB/);
    const mo = await run('mo', {
      server_version: '7.0.5',
      role: 'primary',
      setName: 'rs0',
      maxWireVersion: 21,
    });
    assertHas(mo, 'h2', 'MongoDB');
    assert.match(mo, /rs0/);
  });

  it('is handed to agents like any other check, with the credentials filled in only at lease time', async () => {
    const lease = async () =>
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/v1/agent/jobs/next?wait=0',
          headers: { authorization: 'Bearer syn_testtoken_local' },
        })
      ).json();
    await ctx.db.query(`UPDATE jobs SET status = 'done'`);
    await ctx.db.query(`UPDATE checks SET enabled = false WHERE slug <> 'pg'`);
    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '1 hour'`);
    const { scheduleTick } = await import('../src/scheduler');
    await scheduleTick(ctx.db);
    const job = await lease();
    assert.equal(job.check.type, 'postgres');
    assert.equal(job.check.target, 'db.example.com:5432');
    assert.equal(job.check.config.password, 'x', 'the secret is resolved for the agent');
    assert.equal(
      (await cfgOf('pg')).config.password,
      '{{secret.DB_PASSWORD}}',
      'and stays a reference at rest',
    );
    await addCheckVia(ctx, { name: 'unused', slug: 'unused' });
  });
});
