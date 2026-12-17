import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkDestination, classify, outboundFetch } from '../src/destinations';
import { deliver } from '../src/notify';
import { testConfig } from './helpers';

describe('where alerts may be sent', () => {
  it('sorts addresses: link-local and unspecified are never destinations, private ones are a choice', () => {
    const kinds: Record<string, string> = {
      '169.254.169.254': 'link-local',
      '169.254.0.1': 'link-local',
      'fe80::1': 'link-local',
      'fd00:ec2::254': 'link-local',
      '::ffff:169.254.169.254': 'link-local', // the metadata address written as IPv6
      '::ffff:a9fe:a9fe': 'link-local', // the same, in the hex spelling
      '::a9fe:a9fe': 'link-local', // IPv4-compatible
      '64:ff9b::a9fe:a9fe': 'link-local', // NAT64
      '::ffff:7f00:1': 'private',
      '100.100.100.200': 'link-local', // Alibaba Cloud instance metadata
      '168.63.129.16': 'link-local', // Azure's wire server
      '[::1]': 'private',
      '0.0.0.0': 'unspecified',
      '::': 'unspecified',
      '127.0.0.1': 'private',
      '10.1.2.3': 'private',
      '172.16.0.9': 'private',
      '172.32.0.9': 'public',
      '192.168.1.1': 'private',
      '100.64.0.1': 'private',
      '::1': 'private',
      'fd12:3456::1': 'private',
      '93.184.216.34': 'public',
      '2606:2800:220:1:248:1893:25c8:1946': 'public',
    };
    for (const [address, kind] of Object.entries(kinds))
      assert.equal(classify(address), kind, address);
  });

  it('refuses the metadata address always, and private networks only when asked', async () => {
    for (const blockPrivate of [false, true]) {
      const meta = await checkDestination('http://169.254.169.254/latest/meta-data/', blockPrivate);
      assert.equal(meta.ok, false);
      assert.match(meta.reason ?? '', /link-local/);
    }
    assert.equal(
      (await checkDestination('http://192.168.1.50:8123/hook', false)).ok,
      true,
      'the usual homelab receiver',
    );
    const blocked = await checkDestination('http://192.168.1.50:8123/hook', true);
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason ?? '', /WEBHOOK_BLOCK_PRIVATE/);
    assert.equal((await checkDestination('http://[::1]:9/x', true)).ok, false);
    assert.equal((await checkDestination('not a url', false)).ok, false);
    assert.equal(
      (await checkDestination('https://example.invalid.', false)).ok,
      true,
      'a name that does not resolve fails in the request with its own message',
    );
  });

  it('does not send an alert to a refused address, and says why', async () => {
    let called = false;
    const fetchFn = (async () => {
      called = true;
      return { ok: true, status: 200 };
    }) as never;
    const channel = {
      kind: 'webhook',
      url: 'http://169.254.169.254/latest/api/token',
      org_id: '00000000-0000-0000-0000-000000000000',
    } as never;
    const event = { state: 'firing', rule: 'r', message: 'm', check: 'c', agent: 'a' } as never;
    const db = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    const out = await deliver(db, testConfig(), fetchFn, undefined, channel, event);
    assert.equal(called, false, 'nothing was sent');
    assert.equal(out.delivered, false);
    assert.match(out.error ?? '', /link-local/);
  });

  it('follows a redirect only to a place a request could go directly', async () => {
    const real = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (url: string) => {
      seen.push(String(url));
      if (String(url).startsWith('http://93.184.216.34/start'))
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      return new Response('credentials', { status: 200 });
    }) as typeof fetch;
    try {
      await assert.rejects(
        outboundFetch('http://93.184.216.34/start', { method: 'GET', headers: {} }),
        /link-local/,
      );
      assert.deepEqual(
        seen,
        ['http://93.184.216.34/start'],
        'the metadata address was never contacted',
      );
    } finally {
      globalThis.fetch = real;
    }
  });

  it('follows an ordinary redirect, drops the body after a 302 and the credential across origins', async () => {
    const real = globalThis.fetch;
    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] =
      [];
    globalThis.fetch = (async (
      url: string,
      init: { method: string; headers: Record<string, string>; body?: string },
    ) => {
      calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      if (calls.length === 1)
        return new Response(null, {
          status: 302,
          headers: { location: 'http://93.184.216.35/next' },
        });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    try {
      const res = await outboundFetch('http://93.184.216.34/a', {
        method: 'POST',
        headers: { authorization: 'Bearer x', 'x-keep': '1' },
        body: '{}',
      });
      assert.equal(res.status, 200);
      assert.equal(calls[1].method, 'GET');
      assert.equal(calls[1].body, undefined);
      assert.equal(calls[1].headers.authorization, undefined);
      assert.equal(calls[1].headers['x-keep'], '1');
    } finally {
      globalThis.fetch = real;
    }
  });

  it('stops after too many redirects', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://93.184.216.34/again' },
      })) as typeof fetch;
    try {
      await assert.rejects(
        outboundFetch('http://93.184.216.34/a', { method: 'GET', headers: {} }),
        /redirects/,
      );
    } finally {
      globalThis.fetch = real;
    }
  });
});
