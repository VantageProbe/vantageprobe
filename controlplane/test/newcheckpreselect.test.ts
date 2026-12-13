import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { TYPES as FORM_TYPES } from '../src/checkform';
import { TYPES as PICKER_TYPES } from '../src/pages.kit';

describe('opening the new check form on a kind of check', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('offers every kind of check the form accepts, Agent mesh included', () => {
    assert.deepEqual([...PICKER_TYPES], [...FORM_TYPES]);
  });

  it('selects the kind named in the address, and ignores one that does not exist', async () => {
    const get = (q: string) =>
      ctx.app.inject({ method: 'GET', url: `/checks/new${q}`, headers: ADMIN }).then((r) => r.body);
    assert.match(await get('?type=a2a'), /<option value="a2a" selected>Agent mesh<\/option>/);
    assert.match(await get('?type=nonsense'), /<option value="http" selected>HTTP<\/option>/);
    const mesh = await ctx.app.inject({ method: 'GET', url: '/mesh', headers: ADMIN });
    assert.match(mesh.body, /href="\/checks\/new\?type=a2a"/);
  });
});
