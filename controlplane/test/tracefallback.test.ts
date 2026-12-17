import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { readAll, withTraceFallback } from '../src/tracefallback';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';

const VIEWER =
  '<!DOCTYPE html><html><head><title>Playwright Trace Viewer</title><script type="module" src="./index.js"></script></head><body><div id="root"></div></body></html>';

describe('the trace viewer over plain HTTP', () => {
  it('puts the fallback in front of the viewer’s own scripts', () => {
    const out = withTraceFallback(VIEWER);
    const fb = out.indexOf('isSecureContext');
    assert.ok(fb > 0 && fb < out.indexOf('./index.js'), 'runs before the viewer');
    assert.match(out, /The trace viewer needs HTTPS/);
    assert.match(out, /trace\.playwright\.dev/);
    assert.match(out, /npx playwright show-trace/);
    // the download is offered only for a trace on this server
    assert.match(
      out,
      /u\.origin === location\.origin && u\.pathname\.indexOf\('\/artifacts\/'\) === 0/,
    );
    assert.match(
      withTraceFallback('<html><head></head><body></body></html>'),
      /isSecureContext[\s\S]*<\/head>/,
    );
  });
  it('reads streams, buffers and strings', async () => {
    assert.equal(await readAll(Readable.from([Buffer.from('a'), Buffer.from('b')])), 'ab');
    assert.equal(await readAll(Buffer.from('c')), 'c');
    assert.equal(await readAll('d'), 'd');
  });

  let ctx: TestCtx;
  let uid = '';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', type: 'http', target: 'https://x.test' });
    await runCheck(ctx, 'shop');
    uid = (await ctx.db.query(`SELECT uid FROM runs ORDER BY ts DESC LIMIT 1`)).rows[0].uid;
    const dir = path.join(ctx.cfg.artifactDir, uid, 'html', 'trace');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      VIEWER.replace('Playwright Trace Viewer', 'agent-copy'),
    );
    fs.writeFileSync(path.join(dir, 'other.html'), VIEWER);
  });
  after(async () => {
    await ctx.close();
  });
  it('is served with the report’s trace viewer page, and nowhere else', async () => {
    const r = await ctx.app.inject({
      url: `/artifacts/${uid}/html/trace/index.html?trace=x`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.match(r.body, /The trace viewer needs HTTPS/);
    assert.doesNotMatch(r.body, /agent-copy/, 'the shipped viewer is served, not the agent’s copy');
    const o = await ctx.app.inject({
      url: `/artifacts/${uid}/html/trace/other.html`,
      headers: ADMIN,
    });
    assert.ok(!o.body.includes('isSecureContext'));
  });
});
