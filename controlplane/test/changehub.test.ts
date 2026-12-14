import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ADMIN, addCheckVia, makeApp, runCheck, TEST_DB, type TestCtx } from './helpers';
import { type Change, ChangeHub, concerns } from '../src/changehub';

const until = async (ok: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('which pages a change concerns', () => {
  const c = (kind: Change['kind'], ...checks: string[]): Change => ({ kind, checks });
  it('a check page hears of its own check only', () => {
    assert.equal(concerns('/checks/abc', c('r', 'abc')), true);
    assert.equal(concerns('/checks/abc?run=job-1', c('j', 'x', 'abc')), true);
    assert.equal(concerns('/checks/abc', c('r', 'def')), false);
  });
  it('the lists and the overview hear of everything, the alerts page of alerts', () => {
    assert.equal(concerns('/', c('r', 'x')), true);
    assert.equal(concerns('/checks', c('j', 'x')), true);
    assert.equal(concerns('/alerts', c('r', 'x')), false);
    assert.equal(concerns('/alerts', c('a', 'x')), true);
    assert.equal(concerns('/settings', c('a', 'x')), false);
  });
});

describe('changes pushed to open pages', () => {
  let ctx: TestCtx;
  let hub: ChangeHub;
  let orgId: string;
  let checkId: string;
  let base: string;
  before(async () => {
    hub = new ChangeHub(TEST_DB);
    ctx = await makeApp({}, undefined, undefined, { changes: hub });
    hub.start();
    await until(() => hub.live);
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    const r = (await ctx.db.query(`SELECT c.id, c.org_id FROM checks c WHERE slug = 'shop'`))
      .rows[0];
    checkId = r.id;
    orgId = r.org_id;
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as { port: number }).port}`;
  });
  after(async () => {
    hub?.stop();
    await ctx?.close();
  });

  it('hears a result, and the run being picked up and finished, from Postgres', async () => {
    const got: Change[] = [];
    const off = hub.subscribe(orgId, (c) => got.push(c));
    const other = hub.subscribe('00000000-0000-0000-0000-000000000000', () => {
      throw new Error('another team heard it');
    });
    await runCheck(ctx, 'shop');
    await until(() => got.some((c) => c.kind === 'r') && got.some((c) => c.kind === 'j'));
    assert.ok(got.filter((c) => c.kind === 'r').every((c) => c.checks.includes(checkId)));
    off();
    other();
    assert.equal(hub.listening, 0);
  });

  it('streams "change" to a page that is open, and stops when it closes', async () => {
    const events: string[] = [];
    const req = http.get(`${base}/ui/events?path=${encodeURIComponent(`/checks/${checkId}`)}`, {
      headers: ADMIN,
    });
    const res = await new Promise<http.IncomingMessage>((ok) => req.on('response', ok));
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /text\/event-stream/);
    res.setEncoding('utf8');
    res.on('data', (d: string) => events.push(d));
    await until(() => events.join('').includes('event: hello'));
    await until(() => hub.listening === 1);
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    await until(() => events.join('').includes('event: change'));
    const data = /event: change\ndata: (.*)\n/.exec(events.join(''))![1];
    assert.ok(JSON.parse(data).kinds.includes('r'));
    req.destroy();
    await until(() => hub.listening === 0);
  });

  it('a page of another check is not told', async () => {
    const events: string[] = [];
    const req = http.get(
      `${base}/ui/events?path=${encodeURIComponent('/checks/00000000-0000-0000-0000-000000000001')}`,
      { headers: ADMIN },
    );
    const res = await new Promise<http.IncomingMessage>((ok) => req.on('response', ok));
    res.setEncoding('utf8');
    res.on('data', (d: string) => events.push(d));
    await until(() => hub.listening === 1);
    await runCheck(ctx, 'shop');
    await new Promise((r) => setTimeout(r, 600));
    assert.doesNotMatch(events.join(''), /event: change/);
    req.destroy();
    await until(() => hub.listening === 0);
  });

  it('is only for someone signed in', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/ui/events?path=/' });
    assert.notEqual(r.statusCode, 200);
  });
  it('says "no stream" when the server cannot push, so the page asks on its own', async () => {
    hub.stop();
    const r = await ctx.app.inject({ method: 'GET', url: '/ui/events?path=/', headers: ADMIN });
    assert.equal(r.statusCode, 204);
  });
});
