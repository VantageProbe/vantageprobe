import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { trustedProxies, peerTrusted, buildApp } from '../src/app';
import { testConfig, freshDb, fakeDns } from './helpers';

describe('who may say which client a request came from', () => {
  it('reads the setting', () => {
    assert.equal(trustedProxies('true'), true);
    assert.equal(trustedProxies('false'), false);
    assert.equal(trustedProxies(''), false);
    assert.deepEqual(trustedProxies('loopback, 10.0.0.0/8'), ['loopback', '10.0.0.0/8']);
  });

  it('ignores X-Forwarded-For from a peer that is not a trusted proxy', async () => {
    const db = await freshDb();
    const app = buildApp({ db, cfg: testConfig(), dns: fakeDns });
    app.get('/whoami', async (req) => ({ ip: req.ip }));
    try {
      const viaProxy = await app.inject({
        method: 'GET',
        url: '/whoami',
        remoteAddress: '10.1.2.3',
        headers: { 'x-forwarded-for': '203.0.113.9' },
      });
      assert.equal(viaProxy.json().ip, '203.0.113.9', 'a private-network proxy is believed');
      const direct = await app.inject({
        method: 'GET',
        url: '/whoami',
        remoteAddress: '198.51.100.7',
        headers: { 'x-forwarded-for': '1.2.3.4' },
      });
      assert.equal(
        direct.json().ip,
        '198.51.100.7',
        'a client on the internet cannot choose its address',
      );
    } finally {
      await app.close();
    }
  });
});

describe('peerTrusted', () => {
  it('follows the same setting Fastify gets', () => {
    const t = peerTrusted('loopback,10.1.0.0/16');
    assert.equal(t('127.0.0.1'), true);
    assert.equal(t('::ffff:127.0.0.1'), true);
    assert.equal(t('10.1.2.3'), true);
    assert.equal(t('10.2.0.1'), false);
    assert.equal(t('203.0.113.9'), false);
    assert.equal(t(undefined), false);
    assert.equal(peerTrusted('true')('203.0.113.9'), true);
    assert.equal(peerTrusted('false')('127.0.0.1'), false);
    assert.equal(peerTrusted('uniquelocal')('192.168.1.5'), true);
  });
});
