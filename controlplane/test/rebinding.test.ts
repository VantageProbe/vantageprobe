import assert from 'node:assert/strict';
import dnsCb from 'node:dns';
import http from 'node:http';
import { after, describe, it, mock } from 'node:test';
import { outboundFetch } from '../src/destinations';

describe('a name that answers differently at connection time', () => {
  const server = http.createServer((_q, r) => r.end('hello'));
  const listening = new Promise<number>((ok) =>
    server.listen(0, '127.0.0.1', () => ok((server.address() as { port: number }).port)),
  );
  after(() => {
    mock.restoreAll();
    server.close();
  });
  const answer = (address: string) =>
    mock.method(dnsCb, 'lookup', ((
      _h: string,
      opts: { all?: boolean },
      cb: (...a: unknown[]) => void,
    ) => (opts.all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4))) as never);

  it('is not connected to when the address it gives then is a cloud metadata address', async () => {
    answer('169.254.169.254');
    await assert.rejects(
      outboundFetch('http://rebind.example/', { method: 'GET', headers: {} }, false),
      (e: Error) =>
        /link-local address/.test(
          String((e as Error & { cause?: Error }).cause?.message ?? e.message),
        ),
    );
  });

  it('is refused when it points at a private address and private addresses are blocked', async () => {
    answer('10.1.2.3');
    await assert.rejects(
      outboundFetch('http://rebind.example/', { method: 'GET', headers: {} }, true),
    );
  });

  it('still works for an allowed address, through the guarded connection', async () => {
    const port = await listening;
    answer('127.0.0.1');
    const res = await outboundFetch(
      `http://rebind.example:${port}/`,
      { method: 'GET', headers: {} },
      false,
    );
    assert.equal(await res.text(), 'hello');
  });
});
