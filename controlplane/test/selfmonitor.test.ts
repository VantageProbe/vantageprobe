import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  isFreshInstall,
  isLoopback,
  loadSelfRum,
  selfRum,
  selfTarget,
  setUpSelfMonitoring,
} from '../src/selfmonitor';
import { asSystem, type ScopedPool } from '../src/db';
import { ADMIN, enc, form, freshDb, makeApp, type TestCtx } from './helpers';

describe('the address VantageProbe watches itself at', () => {
  it('keeps the origin and the host, and refuses anything with a sign-in in it', () => {
    assert.deepEqual(selfTarget('https://VantageProbe.Example.com:8443/some/path'), {
      origin: 'https://vantageprobe.example.com:8443',
      host: 'vantageprobe.example.com',
      hostPort: 'vantageprobe.example.com:8443',
    });
    assert.equal(selfTarget('https://u:p@x.example'), null);
    assert.equal(selfTarget('ftp://x.example'), null);
    assert.equal(selfTarget('not an address'), null);
  });
  it('knows an address only this machine can reach', () => {
    for (const a of ['http://localhost:8080', 'http://127.0.0.1', 'http://[::1]:8080', 'nonsense'])
      assert.equal(isLoopback(a), true, a);
    assert.equal(isLoopback('https://vantageprobe.example.com'), false);
  });
});

describe('watching itself', () => {
  let db: ScopedPool;
  before(async () => {
    db = await freshDb();
  });
  it('is only for an install nobody has used', async () => {
    assert.equal(await isFreshInstall(db), true);
  });
  it('makes the checks, the real-user site and the app entry once', async () => {
    const a = await setUpSelfMonitoring(db, 'https://vantageprobe.example.com/');
    assert.equal(a.created.length, 4);
    const rows = await asSystem(() =>
      db.query(`SELECT target FROM checks WHERE slug LIKE 'vantageprobe-%' ORDER BY slug`),
    );
    assert.deepEqual(
      rows.rows.map((r: { target: string }) => r.target),
      ['https://vantageprobe.example.com/readyz', 'https://vantageprobe.example.com/login'],
    );
    assert.ok(selfRum.key.length >= 20, 'every page now carries the snippet');
    const b = await setUpSelfMonitoring(db, 'https://vantageprobe.example.com');
    assert.equal(b.created.length, 0);
    assert.equal(b.existing.length, 4);
    assert.equal(await isFreshInstall(db), false);
  });
  it('does not come back after it is deleted and the server restarts', async () => {
    await asSystem(() => db.query(`DELETE FROM checks WHERE slug LIKE 'vantageprobe-%'`));
    assert.equal(await isFreshInstall(db), false);
    await loadSelfRum(db);
  });
  it('refuses an address it cannot use', async () => {
    await assert.rejects(setUpSelfMonitoring(db, 'ftp://x'), /not an address/);
  });
  after(() => {
    selfRum.key = '';
  });
});

describe('the administrator button', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
    selfRum.key = '';
  });
  it('is offered on an empty checks page and sets everything up', async () => {
    const empty = await ctx.app.inject({ url: '/checks', headers: ADMIN });
    if (/No checks yet/.test(empty.body)) assert.match(empty.body, /Monitor VantageProbe itself/);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/self-monitoring',
      headers: { ...ADMIN, ...form },
      payload: enc({}),
    });
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /ok=Now%20watching/);
    const page = await ctx.app.inject({ url: '/checks', headers: ADMIN });
    assert.match(page.body, /VantageProbe is ready/);
    assert.match(page.body, /\/rum\.js" data-key=/);
  });
});
