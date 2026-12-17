import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { auditSettled } from '../src/audit/chain';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { verifyJwt } from '../src/jwt';
import type { OidcFetch } from '../src/oidc';
import { createScimToken } from '../src/scim';
import { assertHas } from './dom';

const ISS = 'https://idp.example.com',
  CID = 'vantageprobe-app';
const b64 = (o: unknown) =>
  Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

/** A tiny in-process identity provider: discovery, JWKS, token endpoint. Signs real RS256 tokens. */
function fakeIdp() {
  const mk = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
  let key = mk();
  let kid = 'k1';
  const state = {
    claims: {} as Record<string, unknown>,
    sign: undefined as undefined | ((s: string) => string),
    expect: undefined as undefined | { verifier?: string; challenge?: string },
    tokenCalls: 0,
    auth: '',
  };
  const jwk = () => ({
    ...(key.publicKey.export({ format: 'jwk' }) as object),
    kid,
    use: 'sig',
    alg: 'RS256',
  });
  const sign = (header: object, payload: object, k = key.privateKey) => {
    const s = `${b64(header)}.${b64(payload)}`;
    return `${s}.${createSign('sha256').update(s).sign(k).toString('base64url')}`;
  };
  const fetcher: OidcFetch = async (url, init) => {
    const u = new URL(url);
    const j = (o: unknown) => ({ ok: true, status: 200, json: async () => o });
    if (u.pathname === '/.well-known/openid-configuration')
      return j({
        issuer: ISS,
        authorization_endpoint: `${ISS}/authorize`,
        token_endpoint: `${ISS}/token`,
        jwks_uri: `${ISS}/jwks`,
        userinfo_endpoint: `${ISS}/userinfo`,
      });
    if (u.pathname === '/jwks') return j({ keys: [jwk()] });
    if (u.pathname === '/userinfo') return { ok: false, status: 401, json: async () => ({}) };
    if (u.pathname === '/token') {
      state.tokenCalls++;
      state.auth = init?.headers?.authorization ?? '';
      const p = new URLSearchParams(init?.body ?? '');
      if (p.get('code') !== 'good-code')
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
      state.expect = { verifier: p.get('code_verifier') ?? '' };
      return j({
        id_token: state.sign ? state.sign('') : sign({ alg: 'RS256', kid }, state.claims),
        access_token: 'at',
        token_type: 'Bearer',
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return {
    fetcher,
    state,
    sign,
    rotate: () => {
      key = mk();
      kid = 'k2';
    },
    other: mk,
  };
}

describe('OpenID Connect sign-in', () => {
  let ctx: TestCtx;
  const idp = fakeIdp();
  let nonce = '';
  const now = () => Math.floor(Date.now() / 1000);
  const claims = (over: Record<string, unknown> = {}) => ({
    iss: ISS,
    aud: CID,
    sub: 'u-1001',
    exp: now() + 300,
    iat: now(),
    nonce,
    email: 'ana@corp.example',
    email_verified: true,
    preferred_username: 'ana',
    groups: ['vantageprobe-team:main:viewer'],
    ...over,
  });
  /** Starts a login, returns the state, and records the nonce the app chose. */
  const begin = async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/login/oidc?next=/checks' });
    assert.equal(r.statusCode, 302);
    const u = new URL(String(r.headers.location));
    assert.equal(u.origin + u.pathname, `${ISS}/authorize`);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('client_id'), CID);
    assert.equal(u.searchParams.get('redirect_uri'), 'http://cp.test/login/oidc/callback');
    assert.match(u.searchParams.get('scope')!, /openid/);
    nonce = u.searchParams.get('nonce')!;
    return {
      state: u.searchParams.get('state')!,
      challenge: u.searchParams.get('code_challenge')!,
    };
  };
  /** The browser that started the sign-in carries the cookie the app set; cookie: false is someone else's browser. */
  const callback = (state: string, code = 'good-code', cookie = true) =>
    ctx.app.inject({
      method: 'GET',
      url: `/login/oidc/callback?code=${code}&state=${state}`,
      headers: cookie ? { cookie: `cs_oidc_state=${state}` } : {},
    });

  before(async () => {
    ctx = await makeApp(
      {
        oidcIssuer: ISS,
        oidcClientId: CID,
        oidcClientSecret: 's3cret',
        oidcTeamGroupPrefix: 'vantageprobe-team:',
        oidcAdminGroup: 'vantageprobe-admins',
        oidcAllowedDomains: ['corp.example'],
      },
      undefined,
      undefined,
      { oidcFetch: idp.fetcher },
    );
    await ctx.db.query(
      `INSERT INTO orgs (slug, name) VALUES ('payments','Payments') ON CONFLICT DO NOTHING`,
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('verifies RS256 signatures and refuses unsigned, wrongly signed and HS256 tokens', () => {
    const jwks = { keys: [] as any[] };
    const { publicKey, privateKey } = idp.other();
    jwks.keys.push({ ...(publicKey.export({ format: 'jwk' }) as object), kid: 'a' });
    const tok = idp.sign({ alg: 'RS256', kid: 'a' }, { x: 1 }, privateKey);
    assert.deepEqual(verifyJwt(tok, jwks).payload, { x: 1 });
    assert.throws(() => verifyJwt(tok.slice(0, -4) + 'AAAA', jwks), /bad signature/);
    assert.throws(
      () => verifyJwt(`${b64({ alg: 'none' })}.${b64({ x: 1 })}.`, jwks),
      /unsupported/,
    );
    assert.throws(
      () => verifyJwt(`${b64({ alg: 'HS256', kid: 'a' })}.${b64({ x: 1 })}.AAAA`, jwks),
      /unsupported/,
    );
    assert.throws(
      () => verifyJwt(idp.sign({ alg: 'RS256', kid: 'a' }, { x: 1 }, idp.other().privateKey), jwks),
      /bad signature/,
    );
    assert.throws(
      () => verifyJwt(idp.sign({ alg: 'RS256', kid: 'zzz' }, { x: 1 }, privateKey), jwks),
      /no matching/,
    );
  });

  it('shows the SSO button on the sign-in page', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/login' });
    assertHas(r.body, '[href="/login/oidc"]');
    assert.match(r.body, /Sign in with SSO/);
  });

  it('signs a person in, creates the account, gives the team role from the groups claim, and honours next', async () => {
    const { state, challenge } = await begin();
    idp.state.claims = claims();
    const r = await callback(state);
    assert.equal(r.statusCode, 302);
    assert.equal(r.headers.location, '/checks');
    assert.equal(
      createHash('sha256').update(idp.state.expect!.verifier!).digest('base64url'),
      challenge,
      'PKCE verifier matches the challenge',
    );
    assert.match(idp.state.auth, /^Basic /);
    const cookie = [r.headers['set-cookie']]
      .flat()
      .map((c) => String(c).split(';')[0])
      .find((c) => c.startsWith('cs_session='))!;
    const me = await ctx.app.inject({ method: 'GET', url: '/settings', headers: { cookie } });
    assert.equal(me.statusCode, 200);
    const u = (
      await ctx.db.query(
        `SELECT u.id, u.username, u.email, u.superadmin, u.oidc_sub FROM users u WHERE oidc_sub = 'u-1001'`,
      )
    ).rows[0];
    assert.deepEqual([u.username, u.email, u.superadmin], ['ana', 'ana@corp.example', false]);
    const m = (
      await ctx.db.query(
        `SELECT o.slug, m.role, m.source FROM org_members m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1`,
        [u.id],
      )
    ).rows;
    assert.deepEqual(m, [{ slug: 'main', role: 'viewer', source: 'oidc' }]);
    const w = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { cookie, ...form, origin: 'http://localhost:80', host: 'localhost:80' },
      payload: enc({ name: 'x', type: 'http', target: 'https://e.com' }),
    });
    assert.notEqual(w.statusCode, 302, 'a viewer cannot create checks');
    assert.ok(
      (await ctx.db.query(`SELECT 1 FROM audit_log WHERE action = 'login' AND actor = 'ana'`))
        .rowCount,
    );
  });

  it('changes roles when the groups change, removes only what the provider granted, and leaves hand-made roles alone', async () => {
    await ctx.db.query(
      `INSERT INTO org_members (org_id, user_id, role, source) SELECT id, (SELECT id FROM users WHERE oidc_sub='u-1001'), 'viewer', 'local' FROM orgs WHERE slug = 'payments'`,
    );
    const { state } = await begin();
    idp.state.claims = claims({
      groups: ['vantageprobe-team:main:admin', 'vantageprobe-team:main:viewer', 'unrelated'],
    });
    assert.equal((await callback(state)).statusCode, 302);
    const rows = async () =>
      (
        await ctx.db.query(
          `SELECT o.slug, m.role, m.source FROM org_members m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = (SELECT id FROM users WHERE oidc_sub='u-1001') ORDER BY 1`,
        )
      ).rows;
    assert.deepEqual(await rows(), [
      { slug: 'main', role: 'admin', source: 'oidc' },
      { slug: 'payments', role: 'viewer', source: 'local' },
    ]);
    const s2 = await begin();
    idp.state.claims = claims({ groups: ['vantageprobe-team:payments:admin'] });
    await callback(s2.state);
    assert.deepEqual(
      await rows(),
      [{ slug: 'payments', role: 'viewer', source: 'local' }],
      'oidc grants removed; the local role is untouched and not overridden',
    );
  });

  it('makes site administrators from the admin group, and refuses people who have no access', async () => {
    let s = await begin();
    idp.state.claims = claims({
      sub: 'u-2',
      preferred_username: 'root',
      email: 'root@corp.example',
      groups: ['vantageprobe-admins'],
    });
    const r = await callback(s.state);
    assert.equal(r.statusCode, 302);
    assert.equal(
      (await ctx.db.query(`SELECT superadmin FROM users WHERE oidc_sub = 'u-2'`)).rows[0]
        .superadmin,
      true,
    );
    s = await begin();
    idp.state.claims = claims({
      sub: 'u-3',
      preferred_username: 'nobody',
      email: 'n@corp.example',
      groups: [],
    });
    const d = await callback(s.state);
    assert.equal(d.statusCode, 403);
    assert.match(d.body, /not in a group/);
    assert.equal(
      (await ctx.db.query(`SELECT 1 FROM users WHERE oidc_sub = 'u-3'`)).rowCount,
      0,
      'no account for someone who may not sign in',
    );
    s = await begin();
    idp.state.claims = claims({
      sub: 'u-4',
      email: 'x@gmail.com',
      groups: ['vantageprobe-team:main:viewer'],
    });
    assert.match((await callback(s.state)).body, /domain is not allowed/);
  });

  it('rejects forged, expired, replayed and mismatched sign-ins', async () => {
    const fail = async (over: Record<string, unknown>, re: RegExp, mutate?: () => void) => {
      const s = await begin();
      idp.state.claims = claims(over);
      mutate?.();
      const r = await callback(s.state);
      assert.equal(r.statusCode, 401, re.source);
      assert.match(r.body, re);
      assert.ok(![r.headers['set-cookie']].flat().some((c) => String(c).startsWith('cs_session=')));
      idp.state.sign = undefined;
    };
    await fail({ nonce: 'someone-elses' }, /does not match this sign-in/);
    await fail({ aud: 'another-app' }, /different application/);
    await fail({ iss: 'https://evil.example' }, /issued by someone else/);
    await fail({ exp: now() - 3600 }, /expired/);
    await fail({}, /signature|signing/, () => {
      idp.state.sign = () =>
        idp.sign({ alg: 'RS256', kid: 'k1' }, claims(), idp.other().privateKey);
    });
    await fail({}, /signing algorithm/, () => {
      idp.state.sign = () => `${b64({ alg: 'none' })}.${b64(claims())}.`;
    });
    const s = await begin();
    idp.state.claims = claims({ sub: 'u-1001' });
    assert.equal((await callback(s.state)).statusCode, 302);
    assert.match(
      (await callback(s.state)).body,
      /expired or was not started here/,
      'a state works once',
    );
    assert.match((await callback('made-up')).body, /expired or was not started here/);
    const s2 = await begin();
    assert.equal((await callback(s2.state, 'bad-code')).statusCode, 401);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/login/oidc/callback?error=access_denied&error_description=nope',
        })
      ).statusCode,
      401,
    );
  });

  it('refuses a sign-in finished in a browser that did not start it, and keeps it usable for the one that did', async () => {
    const { state } = await begin();
    idp.state.claims = claims();
    const other = await callback(state, 'good-code', false);
    assert.equal(other.statusCode, 400);
    assert.ok(!String(other.headers['set-cookie'] ?? '').includes('cs_session'));
    const own = await callback(state);
    assert.equal(own.statusCode, 302);
  });

  it('keeps working after the provider rotates its signing keys, and blocks disabled accounts', async () => {
    idp.rotate();
    let s = await begin();
    idp.state.claims = claims();
    assert.equal((await callback(s.state)).statusCode, 302);
    await ctx.db.query(`UPDATE users SET disabled = true WHERE oidc_sub = 'u-1001'`);
    s = await begin();
    idp.state.claims = claims();
    assert.match((await callback(s.state)).body, /disabled/);
  });

  it('explains a groups overage instead of a vague refusal', async () => {
    const s = await begin();
    idp.state.claims = claims({
      sub: 'u-over',
      preferred_username: 'overage',
      email: 'o@corp.example',
      groups: undefined,
      _claim_names: { groups: 'src1' },
      _claim_sources: { src1: { endpoint: 'https://graph.example/users/u/getMemberObjects' } },
    });
    const r = await callback(s.state);
    assert.equal(r.statusCode, 403);
    assert.match(r.body, /too many groups/);
  });

  it('links an existing account by verified email only', async () => {
    await ctx.db.query(
      `INSERT INTO users (username, password_hash, email) VALUES ('bob.local','x','bob@corp.example'), ('carl.local','x','carl@corp.example')`,
    );
    let s = await begin();
    idp.state.claims = claims({
      sub: 'u-bob',
      preferred_username: 'bob',
      email: 'bob@corp.example',
      email_verified: true,
    });
    await callback(s.state);
    assert.equal(
      (await ctx.db.query(`SELECT username FROM users WHERE oidc_sub = 'u-bob'`)).rows[0].username,
      'bob.local',
    );
    s = await begin();
    idp.state.claims = claims({
      sub: 'u-carl',
      preferred_username: 'carl',
      email: 'carl@corp.example',
      email_verified: false,
    });
    await callback(s.state);
    const c = (await ctx.db.query(`SELECT username, email FROM users WHERE oidc_sub = 'u-carl'`))
      .rows[0];
    assert.notEqual(
      c.username,
      'carl.local',
      'unverified email does not take over an existing account',
    );
    assert.equal(c.email, null);
  });
});

describe('SCIM 2.0 provisioning', () => {
  let ctx: TestCtx;
  let tok: Record<string, string>;
  const call = (method: string, url: string, body?: unknown, headers = tok) =>
    ctx.app.inject({
      method: method as 'GET',
      url: `/scim/v2${url}`,
      headers: { ...headers, 'content-type': 'application/scim+json' },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
  before(async () => {
    ctx = await makeApp();
    tok = { authorization: `Bearer ${await createScimToken(ctx.db, 'Okta', 'admin')}` };
    await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('payments','Payments')`);
  });
  after(async () => {
    await ctx.close();
  });

  it('needs a valid token', async () => {
    assert.equal((await call('GET', '/Users', undefined, {})).statusCode, 401);
    assert.equal(
      (await call('GET', '/Users', undefined, { authorization: 'Bearer scim_wrong' })).statusCode,
      401,
    );
    assert.equal(
      (await call('GET', '/Users', undefined, { authorization: 'Bearer ' + 'syn_testtoken_local' }))
        .statusCode,
      401,
      'agent tokens are not SCIM tokens',
    );
    const sp = await call('GET', '/ServiceProviderConfig');
    assert.equal(sp.statusCode, 200);
    assert.equal(sp.json().patch.supported, true);
  });

  let id = '';
  it('creates, reads, filters, updates and deactivates users', async () => {
    const c = await call('POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'dana@corp.example',
      externalId: 'ext-77',
      emails: [{ value: 'Dana@corp.example', primary: true }],
      active: true,
    });
    assert.equal(c.statusCode, 201);
    id = c.json().id;
    assert.deepEqual(
      [c.json().userName, c.json().externalId, c.json().emails[0].value, c.json().active],
      ['dana@corp.example', 'ext-77', 'dana@corp.example', true],
    );
    assert.equal((await call('POST', '/Users', { userName: 'DANA@corp.example' })).statusCode, 409);
    assert.equal((await call('POST', '/Users', { userName: '!!' })).statusCode, 400);
    const f = (
      await call('GET', '/Users?filter=' + encodeURIComponent('userName eq "dana@corp.example"'))
    ).json();
    assert.equal(f.totalResults, 1);
    assert.equal(f.Resources[0].id, id);
    assert.equal(
      (await call('GET', '/Users?filter=' + encodeURIComponent('externalId eq "nope"'))).json()
        .totalResults,
      0,
    );
    assert.equal(
      (await call('GET', '/Users?filter=' + encodeURIComponent('name.givenName sw "x"')))
        .statusCode,
      400,
    );
    assert.equal((await call('GET', `/Users/${id}`)).json().userName, 'dana@corp.example');
    assert.equal(
      (await call('GET', '/Users/00000000-0000-0000-0000-000000000000')).statusCode,
      404,
    );
    // Okta style (value object) and Entra style (path + string "False")
    assert.equal(
      (
        await call('PATCH', `/Users/${id}`, {
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', value: { externalId: 'ext-78' } }],
        })
      ).json().externalId,
      'ext-78',
    );
    // a session exists, deactivation ends it
    await ctx.db.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('h', $1, now() + interval '1 day')`,
      [id],
    );
    const off = await call('PATCH', `/Users/${id}`, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
    });
    assert.equal(off.json().active, false);
    assert.equal(
      (await ctx.db.query(`SELECT 1 FROM sessions WHERE user_id = $1`, [id])).rowCount,
      0,
    );
    assert.equal(
      (
        await call('PUT', `/Users/${id}`, {
          userName: 'dana@corp.example',
          active: true,
          emails: [{ value: 'dana@corp.example' }],
        })
      ).json().active,
      true,
    );
    assert.equal(
      (await ctx.db.query(`SELECT password_hash FROM users WHERE id = $1`, [id])).rows[0]
        .password_hash,
      'scim$-$-',
      'no usable password',
    );
  });

  it('manages team membership through groups named <team>:<role>', async () => {
    assert.equal((await call('GET', '/Groups/nope:admin')).statusCode, 404);
    const list = (await call('GET', '/Groups')).json();
    assert.ok(list.Resources.some((g: any) => g.displayName === 'payments:admin'));
    const add = await call('PATCH', '/Groups/payments:viewer', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'add', path: 'members', value: [{ value: id }] }],
    });
    assert.equal(add.json().members.length, 1);
    const row = async () =>
      (
        await ctx.db.query(
          `SELECT role, source FROM org_members WHERE user_id = $1 AND org_id = (SELECT id FROM orgs WHERE slug='payments')`,
          [id],
        )
      ).rows[0];
    assert.deepEqual(await row(), { role: 'viewer', source: 'scim' });
    await call('PUT', '/Groups/payments:admin', { members: [{ value: id }] });
    assert.deepEqual(
      await row(),
      { role: 'admin', source: 'scim' },
      'moving a person to the admin group changes the role',
    );
    await call('PATCH', '/Groups/payments:admin', {
      Operations: [{ op: 'remove', path: `members[value eq "${id}"]` }],
    });
    assert.equal(await row(), undefined);
    await auditSettled();
    const logged = (
      await ctx.db.query(
        `SELECT target, detail FROM audit_log WHERE action = 'scim.group_members' ORDER BY id`,
      )
    ).rows;
    assert.ok(
      logged.some((r: any) => r.target === 'payments:viewer' && /add 1 member/.test(r.detail)),
      'group changes are in the audit log',
    );
    // a remove path we cannot read is refused, not treated as "everyone"
    await call('PUT', '/Groups/payments:admin', { members: [{ value: id }] });
    const odd = await call('PATCH', '/Groups/payments:admin', {
      Operations: [{ op: 'remove', path: `members[value co "${id}"]` }],
    });
    assert.equal(odd.statusCode, 400);
    assert.equal((await row())?.role, 'admin', 'the member is still there');
    await call('PATCH', '/Groups/payments:admin', {
      Operations: [{ op: 'remove', path: `members[value eq '${id}']` }],
    });
    assert.equal(await row(), undefined, 'single quotes are fine');
    // a role set by hand is not overridden or removed by the provider
    await ctx.db.query(
      `INSERT INTO org_members (org_id, user_id, role, source) SELECT id, $1, 'admin', 'local' FROM orgs WHERE slug='payments'`,
      [id],
    );
    await call('PUT', '/Groups/payments:viewer', { members: [{ value: id }] });
    assert.deepEqual(await row(), { role: 'admin', source: 'local' });
    await call('PUT', '/Groups/payments:viewer', { members: [] });
    assert.deepEqual(await row(), { role: 'admin', source: 'local' });
  });

  it('never touches site administrators, and deleting a user removes the account', async () => {
    const sa =
      (await ctx.db.query(`SELECT id FROM users WHERE superadmin LIMIT 1`)).rows[0] ??
      (
        await ctx.db.query(
          `INSERT INTO users (username, password_hash, superadmin) VALUES ('root','x',true) RETURNING id`,
        )
      ).rows[0];
    assert.equal(
      (await call('GET', '/Users')).json().Resources.some((u: any) => u.id === sa.id),
      false,
    );
    assert.equal(
      (
        await call('PATCH', `/Users/${sa.id}`, {
          Operations: [{ op: 'replace', value: { active: false } }],
        })
      ).statusCode,
      403,
    );
    assert.equal((await call('DELETE', `/Users/${sa.id}`)).statusCode, 403);
    assert.equal((await call('DELETE', `/Users/${id}`)).statusCode, 204);
    assert.equal((await call('GET', `/Users/${id}`)).statusCode, 404);
  });

  it('token management is for site administrators and a revoked token stops working', async () => {
    const page = await ctx.app.inject({ method: 'GET', url: '/scim', headers: ADMIN });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /SCIM provisioning/);
    const made = await ctx.app.inject({
      method: 'POST',
      url: '/scim/tokens',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Entra' }),
    });
    const t = /scim_[A-Za-z0-9_-]+/.exec(made.body)![0];
    assert.equal(
      (await call('GET', '/Users', undefined, { authorization: `Bearer ${t}` })).statusCode,
      200,
    );
    const idr = (await ctx.db.query(`SELECT id FROM scim_tokens WHERE name = 'Entra'`)).rows[0].id;
    await ctx.app.inject({
      method: 'POST',
      url: `/scim/tokens/${idr}/revoke`,
      headers: { ...ADMIN, ...form },
      payload: '',
    });
    assert.equal(
      (await call('GET', '/Users', undefined, { authorization: `Bearer ${t}` })).statusCode,
      401,
    );
    assert.ok(
      !(await ctx.db.query(`SELECT token_hash FROM scim_tokens`)).rows.some(
        (r) => r.token_hash === t,
      ),
      'stored hashed',
    );
  });
});
