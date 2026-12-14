import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { assertHas, assertLacks, select } from './dom';

// A team with hundreds of variables and secrets: the form offers a search, and the check page leaves them to the edit form.
describe('a check in a team with many variables and secrets', () => {
  let ctx: TestCtx;
  let check: string;
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });

  before(async () => {
    ctx = await makeApp();
    const org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    for (let i = 0; i < 300; i++) {
      await q(`INSERT INTO variables (org_id, name, value, updated_by) VALUES ($1,$2,'v','test')`, [
        org,
        `VAR_${String(i).padStart(3, '0')}`,
      ]);
    }
    const refs = Array.from({ length: 12 }, (_, i) => `{{var.VAR_${String(i).padStart(3, '0')}}}`);
    check = (
      await q(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id, config) VALUES ('many','Many','http',$1,60,$2,'{}') RETURNING id`,
        [`https://x.test/?${refs.join('&')}`, org],
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('offers a search over every name instead of a button for each', async () => {
    const page = (await get(`/checks/${check}/edit`)).body;
    assertHas(page, '#insert input[type="search"]');
    assertLacks(page, '#insert button.chip', /VAR_/, 'names are not buttons in the page');
    const names = JSON.parse(select(page, '#insert')[0].attrs['data-vars']);
    assert.equal(names.length, 300);
  });

  it('keeps variables and secrets out of the check page', async () => {
    const page = (await get(`/checks/${check}`)).body;
    assertLacks(
      page,
      '.facts div span',
      /^(Variables|Secrets)$/,
      'only the edit form deals with them',
    );
  });
});
