import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net, { type AddressInfo, type Socket } from 'node:net';
import { Client } from 'pg';
import { Listener } from '../src/listener';
import { TEST_DB, up } from './helpers';

const until = async (f: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; !f() && Date.now() < end; )
    await new Promise((r) => setTimeout(r, 10));
  return f();
};

/** The way to Postgres, which can stop carrying anything without closing the connection, like a firewall that forgot about it. */
class Road {
  private pairs = new Set<[Socket, Socket]>();
  private blocked = false;
  private server = net.createServer((near) => {
    const db = new URL(TEST_DB);
    const far = net.connect(Number(db.port || 5432), db.hostname);
    const pair: [Socket, Socket] = [near, far];
    this.pairs.add(pair);
    near.on('data', (d) => this.blocked || far.write(d));
    far.on('data', (d) => this.blocked || near.write(d));
    for (const [a, b] of [
      [near, far],
      [far, near],
    ]) {
      a.on('error', () => b.destroy());
      a.on('close', () => {
        this.pairs.delete(pair);
        b.destroy();
      });
    }
  });
  async open(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    const u = new URL(TEST_DB);
    u.hostname = '127.0.0.1';
    u.port = String((this.server.address() as AddressInfo).port);
    return u.toString();
  }
  block(on: boolean) {
    this.blocked = on;
  }
  close() {
    for (const [a, b] of this.pairs) {
      a.destroy();
      b.destroy();
    }
    this.server.close();
  }
}

// Agents and open pages rely on notifications while the line says it is live, so it must not say so when they do not arrive.
describe('the line for notifications', () => {
  const speaker = new Client({ connectionString: TEST_DB });
  const say = (channel: string, payload: string) =>
    speaker.query('SELECT pg_notify($1, $2)', [channel, payload]);
  let line: Listener | undefined;
  let road: Road | undefined;
  before(() => speaker.connect());
  after(() => speaker.end());
  afterEach(() => {
    line?.stop();
    road?.close();
    road = undefined;
  });

  it('is live once it hears, hands on what it hears, and says when something may have been missed', async () => {
    line = new Listener(TEST_DB);
    const heard: string[] = [];
    let gaps = 0;
    line.on('test_one', (p) => heard.push(`one ${p}`));
    line.onGap(() => gaps++);
    assert.equal(line.live, false);
    await up(line);
    assert.equal(gaps, 1, 'whatever was sent before it was up');
    line.on('test_two', (p) => heard.push(`two ${p}`));
    await until(() => false, 50);
    await say('test_one', 'a');
    await say('test_two', 'b');
    await say('test_three', 'c');
    assert.ok(await until(() => heard.length === 2));
    assert.deepEqual(heard, ['one a', 'two b']);
    line.stop();
    assert.equal(line.live, false);
    assert.equal(gaps, 2, 'nobody keeps waiting for a line that was closed');
    assert.throws(() => line?.on('x; DROP TABLE runs', () => undefined), /bad channel name/);
  });

  it('notices that a connection went dead without closing, and comes back', async () => {
    road = new Road();
    const said: string[] = [];
    line = new Listener(await road.open(), {
      send: say,
      log: (m) => said.push(m),
      checkEveryMs: 50,
      checkWithinMs: 200,
      retryMs: 50,
    });
    let gaps = 0;
    line.onGap(() => gaps++);
    await up(line);
    await until(() => false, 300);
    assert.equal(line.live, true, 'the checks do not disturb a line that works');
    assert.deepEqual([said, gaps], [[], 1]);
    road.block(true);
    assert.ok(await until(() => !line?.live), 'it no longer claims to hear');
    assert.equal(gaps, 2);
    assert.equal(said.length, 1);
    assert.match(said[0], /notifications do not arrive .*looked at every second/);
    road.block(false);
    assert.ok(await until(() => line?.live === true), 'it connected again');
    assert.equal(gaps, 3);
    assert.deepEqual(said.slice(1), ['notifications arrive again']);
  });

  it('is never live where notifications are not delivered, and says so once', async () => {
    // a pooler that lends a connection for one transaction answers LISTEN and delivers nothing
    const said: string[] = [];
    line = new Listener(TEST_DB, {
      send: async () => undefined,
      log: (m) => said.push(m),
      checkWithinMs: 30,
      retryMs: 10,
    });
    line.start();
    await until(() => false, 400);
    assert.equal(line.live, false);
    assert.equal(said.length, 1);
    assert.match(said[0], /pooler in transaction mode/);
  });

  it('does not take trouble elsewhere for its own', async () => {
    let broken = false;
    const said: string[] = [];
    line = new Listener(TEST_DB, {
      send: (channel, payload) =>
        broken ? Promise.reject(new Error('no connection free')) : say(channel, payload),
      log: (m) => said.push(m),
      checkEveryMs: 20,
      checkWithinMs: 50,
    });
    await up(line);
    broken = true;
    await until(() => false, 200);
    assert.equal(line.live, true, 'the word could not be sent, which says nothing about hearing');
    assert.deepEqual(said, []);
  });
});
