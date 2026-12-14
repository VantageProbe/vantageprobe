import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPublicUrl, loadServerSettings } from '../src/serversettings';
import { ADMIN, VIEWER, enc, form, freshDb, makeApp, type TestCtx } from './helpers';

describe('the public address as stored', () => {
  it('keeps only the origin, and refuses what is not an address', () => {
    assert.deepEqual(cleanPublicUrl(' https://P.example.com/x?y '), {
      value: 'https://p.example.com',
    });
    assert.deepEqual(cleanPublicUrl(''), { value: '' });
    assert.ok('error' in cleanPublicUrl('ftp://x'));
    assert.ok('error' in cleanPublicUrl('https://u:p@x.example'));
  });
});

describe('server settings in the interface', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const post = (headers: Record<string, string>, v: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/settings/server',
      headers: { ...headers, ...form },
      payload: enc({ public_url: v }),
    });

  it('an administrator saves the address and it is used at once, and again after a restart', async () => {
    ctx.cfg.publicUrl = '';
    await loadServerSettings(ctx.db, ctx.cfg);
    const r = await post(ADMIN, 'https://vantageprobe.example.com/ignored');
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Saved/);
    assert.equal(ctx.cfg.publicUrl, 'https://vantageprobe.example.com');
    ctx.cfg.publicUrl = '';
    await loadServerSettings(ctx.db, ctx.cfg);
    assert.equal(ctx.cfg.publicUrl, 'https://vantageprobe.example.com');
  });
  it('is refused for anyone who is not an administrator, and for a bad address', async () => {
    assert.equal((await post(VIEWER, 'https://x.example')).statusCode, 403);
    assert.equal((await post(ADMIN, 'nonsense')).statusCode, 400);
  });
  it('lets the environment win', async () => {
    ctx.cfg.publicUrl = 'https://from-env.example';
    await loadServerSettings(ctx.db, ctx.cfg);
    assert.equal((await post(ADMIN, 'https://other.example')).statusCode, 409);
    assert.equal(ctx.cfg.publicUrl, 'https://from-env.example');
    const page = await ctx.app.inject({ url: '/settings/server', headers: ADMIN });
    assert.match(page.body, /takes precedence/);
    await loadServerSettings(ctx.db, { publicUrl: '' });
  });
});
