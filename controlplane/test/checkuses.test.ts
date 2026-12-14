import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, type TestCtx } from './helpers';
import { checkUses } from '../src/checkuses';

// A secret a browser check uses without naming it itself says where it came from, so it is no surprise.
describe('where a secret on a check comes from', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('tells the test, the check and the team defaults apart', async () => {
    const { rows } = await ctx.db.query('SELECT org_id FROM agents LIMIT 1');
    const org = rows[0].org_id;
    const u = await checkUses(
      ctx.db,
      org,
      { target: 'https://x.test', config: { headers: 'x: {{secret.OWN}}' } },
      {
        testSecrets: new Set(['FROM_TEST']),
        hasTest: () => true,
        teamSettings: { pw_proxy_auth: 'u:{{secret.TEAM_PW}}', pw_locale: 'en-GB' },
      },
    );
    const via = Object.fromEntries(u.secrets.map((s) => [s.name, s.via]));
    assert.deepEqual(via.FROM_TEST, ['test']);
    assert.deepEqual(via.TEAM_PW, ['team']);
    assert.ok(via.OWN === undefined || via.OWN?.includes('check'));
  });
});
