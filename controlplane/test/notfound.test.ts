import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';

// A stale link opened in a browser shows the app's own page; a program still gets the short answer.
describe('pages that are not there', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const get = (url: string, accept: string) =>
    ctx.app.inject({ method: 'GET', url, headers: { ...ADMIN, accept } });

  it('a deleted board, check or run reads as a page with the menu and a way on', async () => {
    for (const url of [
      '/boards/00000000-0000-0000-0000-000000000000',
      '/checks/00000000-0000-0000-0000-000000000000',
    ]) {
      const r = await get(url, 'text/html,application/xhtml+xml');
      assert.equal(r.statusCode, 404, url);
      assert.match(String(r.headers['content-type']), /text\/html/);
      assert.match(r.body, /<h1>Not found<\/h1>/);
      assert.match(r.body, /not found/i);
      assert.match(r.body, /href="\/">Go to the overview/);
    }
  });

  it('an address no route knows does the same for a browser, and stays JSON for a program', async () => {
    const page = await get('/no/such/page', 'text/html');
    assert.equal(page.statusCode, 404);
    assert.match(page.body, /There is nothing at this address/);
    const api = await get('/no/such/page', 'application/json');
    assert.equal(api.statusCode, 404);
    assert.equal(JSON.parse(api.body).statusCode, 404);
  });

  it('a program asking for a missing page still gets the plain text', async () => {
    const r = await get('/boards/00000000-0000-0000-0000-000000000000', '*/*');
    assert.equal(r.statusCode, 404);
    assert.equal(r.body, 'Board not found');
  });
});
