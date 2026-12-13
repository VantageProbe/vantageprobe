import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, redactApiSteps, redactBody, redactResultData, redactUrl } from '../src/redact';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl';

describe('credentials in API results', () => {
  it('hides an OAuth response but keeps what is harmless', () => {
    const out = redactBody(
      JSON.stringify({
        access_token: 'ya29.secret',
        refresh_token: 'r-1',
        id_token: JWT,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'read',
      }),
    );
    for (const s of ['ya29.secret', 'r-1', JWT]) assert.ok(!out.includes(s), s);
    const j = JSON.parse(out);
    assert.deepEqual(
      [j.token_type, j.expires_in, j.scope, j.access_token],
      ['Bearer', 3600, 'read', REDACTED],
    );
  });

  it('reads nested JSON, lists, forms, XML and a body that was cut short', () => {
    assert.ok(
      !redactBody(
        '{"data":{"session":{"api_key":"k-123456"}},"list":[{"password":"hunter2"}]}',
      ).match(/k-123456|hunter2/),
    );
    assert.equal(
      redactBody('grant_type=password&username=ana&password=hunter2&client_secret=abc'),
      `grant_type=password&username=ana&password=${REDACTED}&client_secret=${REDACTED}`,
    );
    assert.match(
      redactBody('<r><access_token>abc123</access_token><name>ana</name></r>'),
      new RegExp(
        `<access_token>\\${REDACTED.slice(0, 1)}redacted\\]</access_token><name>ana</name>`,
      ),
    );
    const cut = redactBody('{"access_token":"ya29.verylongtokenvalue","items":[{"id":1},{"id":2');
    assert.ok(!cut.includes('ya29.verylong'), cut);
    assert.match(cut, /"id":1/);
  });

  it('hides a signed token whatever it is called, and leaves a body with nothing to hide as it was sent', () => {
    assert.ok(!redactBody(JSON.stringify({ value: JWT })).includes(JWT));
    assert.ok(
      !redactBody(`header says Bearer abcdefghijklmnop12345`).includes('abcdefghijklmnop12345'),
    );
    const plain = '{"user":"ana","orders":[1,2]}';
    assert.equal(redactBody(plain), plain);
  });

  it('hides credentials in an address, request headers and what an assertion read', () => {
    assert.ok(!redactUrl('https://api.test/x?access_token=abc123&page=2').includes('abc123'));
    assert.match(redactUrl('https://api.test/x?access_token=abc123&page=2'), /page=2/);
    const [s] = redactApiSteps([
      {
        name: 'login',
        url: 'https://api.test/me?token=zzz999',
        request: {
          headers: { Authorization: 'Bearer abc', 'X-Trace': 't' },
          body: 'client_secret=s3cr3t&client_id=abc',
        },
        response: { headers: { 'Set-Cookie': 'sid=1' }, body: '{"access_token":"tok-12345"}' },
        assertions: [
          { text: 'json $.access_token exists', ok: true, got: 'tok-12345' },
          { text: 'json $.name = ana', ok: true, got: 'ana' },
        ],
      },
    ]) as Record<string, any>[];
    const all = JSON.stringify(s);
    for (const secret of ['zzz999', 's3cr3t', 'sid=1', 'tok-12345', 'Bearer abc'])
      assert.ok(!all.includes(secret), secret);
    assert.equal(s.request.headers['X-Trace'], 't');
    assert.match(s.request.body, /client_id=abc/);
    assert.equal(s.assertions[1].got, 'ana');
  });

  it('hides credentials in an HTTP run: addresses, redirects, headers', () => {
    const d = redactResultData({
      url: 'https://x.test/a?token=abc123&q=1',
      final_url: 'https://x.test/b?api_key=zzz999',
      request: { headers: { Authorization: 'Bearer abc', Accept: '*/*' } },
      response: { headers: { 'Set-Cookie': 'sid=1', Server: 'nginx' } },
      redirects: {
        count: 1,
        hops: [
          {
            from: 'https://x.test/a?token=abc123',
            to: 'https://x.test/b?api_key=zzz999',
            status: 302,
          },
        ],
      },
    }) as Record<string, any>;
    const all = JSON.stringify(d);
    for (const secret of ['abc123', 'zzz999', 'sid=1', 'Bearer abc'])
      assert.ok(!all.includes(secret), secret);
    assert.equal(d.response.headers.Server, 'nginx');
    assert.match(d.url, /q=1/);
  });
});
