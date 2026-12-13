import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { buildConfig, FormError } from '../src/checkform';

const bad = (type: string, b: Record<string, string>, re: RegExp) =>
  assert.throws(
    () => buildConfig(type, b),
    (e) => e instanceof FormError && re.test(e.message),
  );

describe('what an HTTP check sends and how it connects', () => {
  it('keeps headers, a body, a sign-in, status ranges and the redirect choice', () => {
    const cfg = buildConfig('http', {
      cfg_method: 'post',
      cfg_expect_status: '200-299, 301',
      cfg_headers: 'Accept: application/json\nAuthorization: Bearer {{secret.API_TOKEN}}',
      cfg_body: '{"ping": true}',
      cfg_body_type: 'json',
      cfg_http_auth: 'oauth2',
      cfg_oauth_token_url: 'https://login.example.com/token',
      cfg_oauth_client_id: 'orders',
      cfg_oauth_client_secret: '{{secret.OAUTH_SECRET}}',
      cfg_oauth_scope: 'orders.read',
      cfg_follow_redirects: 'off',
      cfg_ip_version: '6',
      cfg_resolve: '2001:db8::10',
      cfg_client_cert: '{{secret.CLIENT_CERT}}',
      cfg_client_key: '{{secret.CLIENT_KEY}}',
      cfg_tls_min: '1.3',
    });
    assert.deepEqual(cfg.headers, {
      Accept: 'application/json',
      Authorization: 'Bearer {{secret.API_TOKEN}}',
    });
    assert.equal(cfg.method, 'POST');
    assert.equal(cfg.expect_status, '200-299,301');
    assert.equal(cfg.body_type, 'json');
    assert.equal(cfg.http_auth, 'oauth2');
    assert.equal(cfg.oauth_scope, 'orders.read');
    assert.equal(cfg.follow_redirects, false);
    assert.equal(cfg.ip_version, '6');
    assert.equal(cfg.resolve, '2001:db8::10');
    assert.equal(cfg.tls_min, '1.3');
    // a single status stays a number, as older checks have it; GET is the default and not stored
    const plain = buildConfig('http', { cfg_expect_status: '204', cfg_method: 'GET' });
    assert.equal(plain.expect_status, 204);
    assert.equal(plain.method, undefined);
    assert.equal(plain.follow_redirects, undefined);
    // the connection settings apply to API checks too, the request ones do not
    const api = buildConfig('api', {
      cfg_steps: '[{"url":"https://x.example/h"}]',
      cfg_resolve: '203.0.113.9',
      cfg_headers: 'X: 1',
    });
    assert.equal(api.resolve, '203.0.113.9');
    assert.equal(api.headers, undefined);
  });

  it('never stores a credential typed in plain, and says what to do instead', () => {
    bad('http', { cfg_headers: 'Authorization: Bearer abc123' }, /keep it in a secret/);
    bad('http', { cfg_headers: 'X-Api-Key: abc' }, /\{\{secret\.NAME\}\}/);
    bad('http', { cfg_http_auth: 'bearer', cfg_http_token: 'abc' }, /Token: keep it in a secret/);
    bad(
      'http',
      { cfg_http_auth: 'basic', cfg_http_user: 'ana', cfg_http_password: 'pw' },
      /Password: keep it in a secret/,
    );
    bad(
      'http',
      {
        cfg_http_auth: 'oauth2',
        cfg_oauth_token_url: 'https://x/t',
        cfg_oauth_client_id: 'a',
        cfg_oauth_client_secret: 's',
      },
      /Client secret/,
    );
    bad(
      'http',
      { cfg_client_cert: '-----BEGIN CERTIFICATE-----', cfg_client_key: '{{secret.K}}' },
      /certificate and its private key/,
    );
  });

  it('signs in an API check too, and refuses a plain credential there as well', () => {
    const steps = JSON.stringify([{ name: 'list', url: 'https://api.example.com/orders' }]);
    const cfg = buildConfig('api', {
      cfg_steps: steps,
      cfg_http_auth: 'bearer',
      cfg_http_token: '{{secret.ORDERS_TOKEN}}',
      cfg_client_cert: '{{secret.CLIENT_CERT}}',
      cfg_client_key: '{{secret.CLIENT_KEY}}',
    });
    assert.equal(cfg.http_auth, 'bearer');
    assert.equal(cfg.http_token, '{{secret.ORDERS_TOKEN}}');
    assert.equal(cfg.client_cert, '{{secret.CLIENT_CERT}}');
    bad(
      'api',
      { cfg_steps: steps, cfg_http_auth: 'bearer', cfg_http_token: 'abc123' },
      /Token: keep it in a secret/,
    );
  });

  it('turns away settings that cannot work', () => {
    bad('http', { cfg_expect_status: 'ok' }, /list and ranges/);
    bad('http', { cfg_method: 'FETCH' }, /Method is/);
    bad('http', { cfg_method: 'POST', cfg_body: '{"a":' }, /not valid JSON/);
    bad(
      'http',
      { cfg_method: 'GET', cfg_body: 'x', cfg_body_type: 'text' },
      /not with GET or HEAD/,
    );
    bad('http', { cfg_headers: 'Host: other.example' }, /set by the agent/);
    bad('http', { cfg_headers: 'not a header' }, /Name: value/);
    bad('http', { cfg_http_auth: 'basic', cfg_http_password: '{{secret.P}}' }, /needs a username/);
    bad('http', { cfg_resolve: 'shop.example.com' }, /IP address/);
    bad('http', { cfg_ip_version: '5' }, /IP version/);
    bad('http', { cfg_tls_min: '1.0' }, /1\.2 or 1\.3/);
  });

  describe('the form', () => {
    let ctx: TestCtx;
    before(async () => {
      ctx = await makeApp();
    });
    after(async () => {
      await ctx.close();
    });
    it('shows the request and connection settings, folded away until used', async () => {
      const page = (await ctx.app.inject({ method: 'GET', url: '/checks/new', headers: ADMIN }))
        .body;
      for (const x of [
        'name="cfg_headers"',
        'name="cfg_body"',
        'name="cfg_http_auth"',
        'OAuth 2.0 client credentials',
        'name="cfg_follow_redirects"',
        'name="cfg_ip_version"',
        'name="cfg_resolve"',
        'name="cfg_client_cert"',
        'name="cfg_tls_min"',
        '<b>Request</b>',
        '<b>Sign-in</b>',
        '<b>Connection</b>',
      ])
        assert.ok(page.includes(x), x);
      assert.match(page, /<select name="cfg_method"><option selected>GET<\/option>/);
    });
  });
});
