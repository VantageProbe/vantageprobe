import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { select } from './dom';

// A value typed into the form comes back exactly as typed. It is escaped once, for the page, and not a second time:
// a second time would show `&amp;` in the box and save it as part of the address.
describe('the edit form shows what was saved', () => {
  let ctx: TestCtx;
  let id: string;
  const target = 'https://shop.example.com/?a=1&b="two"&c=<3';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Escapes',
      slug: 'esc',
      type: 'http',
      target,
      interval_seconds: '60',
      cfg_body_contains: 'Tom & Jerry <b>',
    });
    id = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('puts the target and a setting in their boxes unchanged', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${id}/edit`, headers: ADMIN })
    ).body;
    assert.equal(select(page, 'input[name="target"]')[0].attrs.value, target);
    assert.equal(select(page, 'input[name="cfg_body_contains"]')[0].attrs.value, 'Tom & Jerry <b>');
  });
});
