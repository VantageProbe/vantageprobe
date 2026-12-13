import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';

describe('comparing resolvers', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const config = async (agreement: string) => {
    const loc = await addCheckVia(ctx, {
      name: `Resolvers ${agreement || 'exact'}`,
      type: 'dns',
      target: 'example.com',
      cfg_record_type: 'A',
      cfg_servers: '8.8.8.8, 1.1.1.1',
      cfg_agreement: agreement,
    });
    const id = loc.split('/').pop()!.split('?')[0];
    return (await ctx.db.query('SELECT config FROM checks WHERE id = $1', [id])).rows[0].config;
  };
  it('keeps how much the resolvers must agree, and nothing it does not know', async () => {
    assert.equal((await config('overlap')).agreement, 'overlap');
    assert.equal((await config('any')).agreement, 'any');
    assert.equal((await config('')).agreement, undefined, 'the default is not stored');
    assert.equal((await config('whatever')).agreement, undefined);
    const form = (await ctx.app.inject({ url: '/checks/new', headers: ADMIN })).body;
    assert.match(form, /name="cfg_agreement"/);
  });
});
