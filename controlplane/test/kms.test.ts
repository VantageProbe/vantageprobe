import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validateConfig } from '../src/config';
import { testConfig } from './helpers';
import { resolveSecretsKey } from '../src/kms';

const KEY = Buffer.alloc(32, 7);

function vault(handler: (req: http.IncomingMessage, body: string) => [number, unknown]) {
  return new Promise<{
    url: string;
    seen: { url?: string; headers?: http.IncomingHttpHeaders; body?: string };
    close: () => void;
  }>((resolve) => {
    const seen: { url?: string; headers?: http.IncomingHttpHeaders; body?: string } = {};
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        seen.url = req.url;
        seen.headers = req.headers;
        seen.body = b;
        const [code, out] = handler(req, b);
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    srv.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
        seen,
        close: () => srv.close(),
      }),
    );
  });
}

const cfgFor = (url: string, extra: Record<string, string> = {}) =>
  testConfig({
    secretsKey: extra.SECRETS_KEY ?? '',
    secretsKeyWrapped: 'vault:v1:abc',
    kmsUrl: url,
    kmsKey: 'vp',
    kmsToken: 'tok',
    kmsNamespace: extra.SECRETS_KMS_NAMESPACE ?? '',
  });

test('unwraps the master key through a transit decrypt call', async () => {
  const v = await vault(() => [200, { data: { plaintext: KEY.toString('base64') } }]);
  try {
    const cfg = cfgFor(v.url, { SECRETS_KMS_NAMESPACE: 'team-a' });
    validateConfig(cfg);
    assert.equal((await resolveSecretsKey(cfg)).used, true);
    assert.equal(cfg.secretsKey, KEY.toString('hex'));
    assert.equal(v.seen.url, '/v1/transit/decrypt/vp');
    assert.equal(v.seen.headers?.['x-vault-token'], 'tok');
    assert.equal(v.seen.headers?.['x-vault-namespace'], 'team-a');
    assert.deepEqual(JSON.parse(v.seen.body ?? ''), { ciphertext: 'vault:v1:abc' });
  } finally {
    v.close();
  }
});

test('accepts a key stored as 64 hex characters', async () => {
  const hex = KEY.toString('hex');
  const v = await vault(() => [200, { data: { plaintext: Buffer.from(hex).toString('base64') } }]);
  try {
    const cfg = cfgFor(v.url);
    await resolveSecretsKey(cfg);
    assert.equal(cfg.secretsKey, hex);
  } finally {
    v.close();
  }
});

test('fails closed when refused, unreachable, or the answer is not a key', async () => {
  const denied = await vault(() => [403, { errors: ['permission denied'] }]);
  const short = await vault(() => [
    200,
    { data: { plaintext: Buffer.from('short').toString('base64') } },
  ]);
  try {
    await assert.rejects(resolveSecretsKey(cfgFor(denied.url)), /HTTP 403/);
    await assert.rejects(resolveSecretsKey(cfgFor(short.url)), /not 32 bytes/);
    await assert.rejects(resolveSecretsKey(cfgFor('http://127.0.0.1:1')), /could not reach/);
    const cfg = cfgFor(denied.url);
    await resolveSecretsKey(cfg).catch(() => {});
    assert.equal(cfg.secretsKey, '');
  } finally {
    denied.close();
    short.close();
  }
});

test('does nothing without a wrapped key, and config refuses a half setup or both keys', async () => {
  const cfg = testConfig();
  assert.equal((await resolveSecretsKey(cfg)).used, false);
  assert.throws(
    () => validateConfig(testConfig({ secretsKey: '', kmsUrl: 'http://v' })),
    /needs SECRETS_KEY_WRAPPED/,
  );
  assert.throws(
    () => validateConfig(cfgFor('http://v', { SECRETS_KEY: 'a'.repeat(64) })),
    /not both/,
  );
});
