import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { assertText } from './dom';
import { validProxyUrl } from '../src/proxyprofiles';

describe('saved proxies', () => {
  let ctx: TestCtx;
  const post = (url: string, body: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(body) });
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('accepts proxy URLs that an agent can use, and nothing else', () => {
    assert.equal(validProxyUrl('http://proxy.corp:3128'), true);
    assert.equal(validProxyUrl('socks5://u:{{secret.PW}}@p:1080'), true);
    for (const bad of ['', 'proxy.corp:3128', 'ftp://p', 'http://', '@corp'])
      assert.equal(validProxyUrl(bad), false, bad);
  });

  it('is saved on the Variables page, used by name, and filled in when the agent takes the job', async () => {
    assert.equal(
      (await post('/variables/proxies', { name: 'corp', url: 'nonsense' })).statusCode,
      400,
    );
    const saved = await post('/variables/proxies', { name: 'corp', url: 'http://proxy.corp:3128' });
    assert.equal(saved.statusCode, 200);
    assertText(saved.body, '@corp');
    await addCheckVia(ctx, {
      name: 'Via proxy',
      slug: 'via-proxy',
      type: 'http',
      target: 'https://a.example.com',
      interval_seconds: '60',
      cfg_proxy: '@corp',
    });
    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '1 hour'`);
    await scheduleTick(ctx.db);
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().check.config.proxy, 'http://proxy.corp:3128');
    // changing it changes it for every check that names it; deleting it is refused while one does
    const del = await post('/variables/proxies/corp/delete', {});
    assert.equal(del.statusCode, 400);
    assertText(del.body, 'uses this proxy');
  });

  it('tells the agent when a named proxy does not exist', async () => {
    await ctx.db.query(
      `UPDATE checks SET config = jsonb_set(config, '{proxy}', '"@gone"') WHERE slug = 'via-proxy'`,
    );
    await ctx.db.query(`UPDATE jobs SET status = 'done'`);
    await ctx.db.query(`UPDATE jobs SET scheduled_for = now() - interval '1 hour'`);
    await scheduleTick(ctx.db);
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.deepEqual(r.json().check.missing_vars, ['proxy @gone']);
  });

  it('every proxy field offers the same choices: no proxy, or a saved one by name', async () => {
    await post('/variables/proxies', { name: 'office', url: 'http://proxy.office:3128' });
    const get = async (url: string) =>
      (await ctx.app.inject({ method: 'GET', url, headers: ADMIN })).body;
    for (const url of ['/checks/new', '/tests/defaults']) {
      const body = await get(url);
      assert.match(body, /<datalist id="proxychoices">/, url);
      assert.match(body, /<option value="direct">No proxy<\/option>/, url);
      assert.match(body, /<option value="@office">/, url);
      assert.match(body, /list="proxychoices"/, url);
    }
  });
});
