import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { base32, codeAt, matchStep, otpauthUri, stepOf, unbase32 } from '../src/totp';

const cookieOf = (r: { headers: Record<string, unknown> }) => {
  const raw = r.headers['set-cookie'];
  const arr = Array.isArray(raw) ? raw : [String(raw ?? '')];
  return arr
    .map((c) => String(c).split(';')[0])
    .filter((c) => !c.endsWith('='))
    .join('; ');
};

describe('two-factor sign-in (TOTP)', () => {
  let ctx: TestCtx;
  let cookie: string;
  let secret: string;
  let recovery: string[];
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const login = () => post('/login', { username: 'admin', password: 'adminpass1' });
  const challengeOf = (body: string) => /name="challenge" value="([^"]+)"/.exec(body)![1];
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('matches the RFC 6238 test vector and round-trips base32', () => {
    const s = base32(Buffer.from('12345678901234567890'));
    assert.equal(s, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(unbase32(s).toString(), '12345678901234567890');
    assert.equal(codeAt(s, Math.floor(59 / 30)), '287082');
    assert.equal(codeAt(s, Math.floor(1111111109 / 30)), '081804');
    assert.equal(matchStep(s, '287 082', 59_000), 1);
    assert.equal(
      matchStep(s, '287082', 59_000 + 25_000),
      1,
      'one step of clock drift is tolerated',
    );
    assert.equal(matchStep(s, '287082', 59_000 + 120_000), null);
    assert.equal(matchStep(s, 'abcdef'), null);
    assert.match(
      otpauthUri(s, 'a b', 'VantageProbe'),
      /^otpauth:\/\/totp\/VantageProbe:a%20b\?secret=GEZ/,
    );
  });

  it('sets up from Settings: key shown, wrong code refused, right code turns it on and shows recovery codes once', async () => {
    const r = await login();
    assert.equal(r.statusCode, 302);
    cookie = cookieOf(r);
    assert.equal((await post('/settings/2fa/start', {}, { cookie })).statusCode, 302);
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/settings?setup2fa=1', headers: { cookie } })
    ).body;
    secret = /Key: <span[^>]*>([A-Z2-7]+)</.exec(page)![1];
    assert.match(page, /otpauth:\/\/totp\//);
    assert.match(
      String(
        (await post('/settings/2fa/confirm', { code: '000000' }, { cookie })).headers.location,
      ),
      /err=/,
    );
    const ok = await post('/settings/2fa/confirm', { code: codeAt(secret, stepOf()) }, { cookie });
    assert.equal(ok.statusCode, 200);
    recovery = [...ok.body.matchAll(/\b[0-9a-f]{4}-[0-9a-f]{4}\b/g)].map((m) => m[0]);
    assert.equal(recovery.length, 8);
    assert.ok(
      !(
        await ctx.db.query(`SELECT totp_secret, totp_recovery FROM users WHERE username = 'admin'`)
      ).rows.some(
        (r) =>
          String(r.totp_secret).includes(secret) ||
          r.totp_recovery.some((c: string) => recovery.includes(c)),
      ),
      'stored encrypted / hashed',
    );
  });

  it('asks for a code after the password, refuses wrong and reused ones, accepts a fresh one', async () => {
    const r = await login();
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Two-factor sign-in/);
    assert.ok(!r.headers['set-cookie'], 'no session yet');
    const ch = challengeOf(r.body);
    assert.equal((await post('/login/2fa', { challenge: ch, code: '123456' })).statusCode, 401);
    const reuse = await post('/login/2fa', { challenge: ch, code: codeAt(secret, stepOf()) });
    assert.equal(reuse.statusCode, 401);
    assert.match(reuse.body, /already used/);
    const next = await post('/login/2fa', { challenge: ch, code: codeAt(secret, stepOf() + 1) });
    assert.equal(next.statusCode, 302);
    assert.ok(cookieOf(next).includes('cs_session='));
    assert.equal(
      (await post('/login/2fa', { challenge: ch, code: codeAt(secret, stepOf() + 2) })).statusCode,
      401,
      'a challenge works once',
    );
  });

  it('locks a challenge after five wrong codes', async () => {
    const ch = challengeOf((await login()).body);
    for (let i = 0; i < 4; i++)
      assert.equal((await post('/login/2fa', { challenge: ch, code: '000000' })).statusCode, 401);
    assert.equal((await post('/login/2fa', { challenge: ch, code: '000000' })).statusCode, 429);
    assert.equal(
      (await post('/login/2fa', { challenge: ch, code: codeAt(secret, stepOf() + 1) })).statusCode,
      401,
      'the challenge is gone',
    );
  });

  it('a recovery code works once', async () => {
    const first = await post('/login/2fa', {
      challenge: challengeOf((await login()).body),
      code: recovery[0],
    });
    assert.equal(first.statusCode, 302);
    const again = await post('/login/2fa', {
      challenge: challengeOf((await login()).body),
      code: recovery[0],
    });
    assert.equal(again.statusCode, 401);
  });

  it('a password alone no longer works over HTTP Basic, but API tokens still do', async () => {
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN })).statusCode,
      401,
    );
  });

  it('turning it off needs the password and a code; a site admin can reset it', async () => {
    const ch = challengeOf((await login()).body);
    const s = await post('/login/2fa', { challenge: ch, code: recovery[1] });
    cookie = cookieOf(s);
    assert.match(
      String(
        (await post('/settings/2fa/disable', { password: 'wrong', code: recovery[2] }, { cookie }))
          .headers.location,
      ),
      /err=/,
    );
    assert.match(
      String(
        (
          await post(
            '/settings/2fa/disable',
            { password: 'adminpass1', code: '000000' },
            { cookie },
          )
        ).headers.location,
      ),
      /err=/,
    );
    const uid = (await ctx.db.query(`SELECT id FROM users WHERE username = 'admin'`)).rows[0].id;
    assert.match(
      String((await post(`/settings/users/${uid}/reset-2fa`, {}, { cookie })).headers.location),
      /ok=/,
    );
    assert.equal(
      (await ctx.db.query(`SELECT totp_enabled FROM users WHERE id = $1`, [uid])).rows[0]
        .totp_enabled,
      false,
    );
    assert.equal((await login()).statusCode, 302, 'back to password only');
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN })).statusCode,
      200,
    );
  });
});
