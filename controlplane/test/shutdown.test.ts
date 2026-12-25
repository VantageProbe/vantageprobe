import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { CHANNEL_PATH } from '../src/agentchannel';
import { ChangeHub } from '../src/changehub';
import { Listener } from '../src/listener';
import { JobWake } from '../src/wake';
import { ADMIN, AGENT_AUTH, makeApp, TEST_DB, type TestCtx, up } from './helpers';

/** A request over a connection that is kept, like a browser's or an agent's. */
const get = (url: string, headers: Record<string, string>, agent: http.Agent) =>
  new Promise<http.IncomingMessage>((done, fail) =>
    http.get(url, { headers, agent }, done).on('error', fail),
  );
const ended = (r: NodeJS.EventEmitter) => new Promise<void>((done) => r.once('close', done));

// An upgrade stops one server while others go on: whoever is connected to it has to go to another, and it has to be gone before the
// orchestrator loses patience (10 s) and kills it halfway through what it is still sending.
describe('a server that stops', () => {
  const stopped = async (ctx: TestCtx, line: Listener) => {
    const t = Date.now();
    line.stop();
    await ctx.close();
    return Date.now() - t;
  };
  const start = async () => {
    const line = new Listener(TEST_DB);
    const ctx = await makeApp({}, undefined, undefined, {
      wake: new JobWake(line),
      changes: new ChangeHub(line),
    });
    await up(line);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const base = `127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    return { line, ctx, base, kept: new http.Agent({ keepAlive: true }) };
  };

  it('does not wait for connections nobody uses', async () => {
    const { line, ctx, base, kept } = await start();
    (await get(`http://${base}/healthz`, {}, kept)).resume();
    assert.ok((await stopped(ctx, line)) < 2000);
  });

  it('answers the agents that wait for work at once, and closes their connection', async () => {
    const { line, ctx, base, kept } = await start();
    const answer = get(`http://${base}/api/v1/agent/jobs/next?wait=25`, AGENT_AUTH, kept);
    await new Promise((r) => setTimeout(r, 300));
    const took = await stopped(ctx, line);
    const r = await answer;
    assert.equal(r.statusCode, 204);
    assert.equal(r.headers.connection, 'close');
    assert.ok(took < 2000, `it took ${took} ms`);
  });

  it('ends the streams of open pages, which then connect to another server', async () => {
    const { line, ctx, base, kept } = await start();
    const page = await get(`http://${base}/ui/events?path=/`, ADMIN, kept);
    assert.equal(page.statusCode, 200);
    page.resume();
    const over = ended(page);
    const took = await stopped(ctx, line);
    await over;
    assert.ok(took < 2000, `it took ${took} ms`);
  });

  it('closes the agents’ channels', async () => {
    const { line, ctx, base } = await start();
    const ws = new WebSocket(`ws://${base}${CHANNEL_PATH}`, { headers: AGENT_AUTH });
    await new Promise((done, fail) => ws.once('open', done).once('error', fail));
    const code = new Promise<number>((done) => ws.once('close', done));
    const took = await stopped(ctx, line);
    assert.equal(await code, 1001);
    assert.ok(took < 2000, `it took ${took} ms`);
  });
});
