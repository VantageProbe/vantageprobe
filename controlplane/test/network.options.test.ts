import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { explain } from '../src/notify';
import { assertHas } from './dom';

describe('proxy and certificate options on checks', () => {
  let ctx: TestCtx;
  let n = 0;
  const create = (extra: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: `c${++n}`,
        type: 'http',
        target: 'https://a.test',
        interval_seconds: '60',
        all_agents: 'on',
        ...extra,
      }),
    });
  const cfgOf = async (name: string) =>
    (await ctx.db.query('SELECT config FROM checks WHERE name = $1', [name])).rows[0].config;
  before(async () => {
    ctx = await makeApp();
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'PROXY_PASSWORD', value: 'pw' }),
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('stores proxy and insecure_tls for http, api and browser checks', async () => {
    assert.equal(
      (await create({ cfg_proxy: 'http://proxy.corp:3128', cfg_insecure_tls: 'on' })).statusCode,
      302,
    );
    assert.deepEqual(await cfgOf('c1'), { proxy: 'http://proxy.corp:3128', insecure_tls: true });
    assert.equal((await create({ cfg_proxy: 'direct' })).statusCode, 302);
    assert.deepEqual(await cfgOf('c2'), { proxy: 'direct' });
    assert.equal((await create({})).statusCode, 302);
    assert.deepEqual(await cfgOf('c3'), {}, 'blank means the agent default');
    assert.equal(
      (
        await create({
          type: 'api',
          cfg_steps: '[{"name":"s","method":"GET","url":"https://a.test"}]',
          cfg_proxy: 'socks5://p:1080',
        })
      ).statusCode,
      302,
    );
    assert.equal((await cfgOf('c4')).proxy, 'socks5://p:1080');
    assert.equal(
      (
        await create({
          type: 'browser',
          cfg_spec: 'a.spec.ts',
          cfg_proxy: 'http://p:8080',
          cfg_insecure_tls: 'on',
        })
      ).statusCode,
      302,
    );
    assert.equal((await cfgOf('c5')).insecure_tls, true);
  });
  it('refuses a malformed proxy', async () => {
    for (const bad of ['ftp://p:21', 'proxy.corp:3128', 'http://', 'not a url']) {
      const r = await create({ cfg_proxy: bad });
      assert.equal(r.statusCode, 400, bad);
      assert.match(r.body, /Proxy must be blank/);
    }
  });
  it('lets the proxy URL carry a team secret, and fills it in for the agent', async () => {
    assert.equal(
      (await create({ cfg_proxy: 'http://svc:{{secret.PROXY_PASSWORD}}@proxy.corp:3128' }))
        .statusCode,
      302,
    );
    const r = await create({ cfg_proxy: 'http://svc:{{secret.NOPE}}@proxy.corp:3128' });
    assert.equal(r.statusCode, 400);
    assert.match(r.body, /Unknown secret: NOPE/);
    const { resolveJob } = await import('../src/variables');
    const row = (
      await ctx.db.query(
        `SELECT id, org_id, type, target, config FROM checks WHERE config->>'proxy' LIKE '%secret.PROXY_PASSWORD%'`,
      )
    ).rows[0];
    const job = await resolveJob(ctx.db, ctx.cfg, row.org_id, row);
    assert.equal((job.config as { proxy: string }).proxy, 'http://svc:pw@proxy.corp:3128');
  });
  it('shows the options in the edit form', async () => {
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE name = 'c1'`)).rows[0].id;
    const body = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${id}/edit`, headers: ADMIN })
    ).body;
    assertHas(body, '[name="cfg_proxy"][value="http://proxy.corp:3128"]');
    assertHas(body, '[name="cfg_insecure_tls"][value="on"][checked]');
    assertHas(body, '[data-for="http api browser"]');
  });
});

describe('alert delivery errors say what is wrong', () => {
  const failure = (code: string, message = '') =>
    Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error(message || code), { code }),
    });
  it('explains an untrusted certificate and where to fix it', () => {
    for (const c of [
      'SELF_SIGNED_CERT_IN_CHAIN',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    ]) {
      const m = explain(failure(c), false);
      assert.match(m, /not trusted/);
      assert.match(m, /EXTRA_CA_CERTS/);
      assert.ok(m.includes(c));
    }
  });
  it('points at the proxy for unreachable and unresolvable hosts, and for timeouts', () => {
    assert.match(
      explain(failure('ENOTFOUND', 'getaddrinfo ENOTFOUND hooks.corp'), false),
      /resolve the host name.*HTTPS_PROXY/,
    );
    assert.match(explain(failure('ECONNREFUSED'), false), /could not connect.*HTTPS_PROXY/);
    assert.match(explain(new Error('This operation was aborted'), true), /timed out.*HTTPS_PROXY/);
  });
  it('never reduces a failure to a bare "fetch failed"', () => {
    assert.equal(explain(failure('SOMETHING_ELSE', 'weird'), false), 'fetch failed: weird');
    assert.equal(explain(new Error('plain'), false), 'plain');
  });
});
