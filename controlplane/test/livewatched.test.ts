import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, type TestCtx } from './helpers';

// the live view of a scheduled run: nothing is accepted until someone has the page open
describe('watching a scheduled run', () => {
  let ctx: TestCtx;
  let checkId: string;
  let job: number;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'shop.spec.ts',
    });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    const agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    job = (
      await ctx.db.query(
        `INSERT INTO jobs (check_id, agent_id, status, leased_at, manual) VALUES ($1, $2, 'leased', now(), false) RETURNING id`,
        [checkId, agent],
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });
  const watched = async () =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/agent/jobs/${job}/watched`,
        headers: AGENT_AUTH,
      })
    ).json().watched;
  const post = (body: object) =>
    ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/jobs/${job}/live`,
      headers: AGENT_AUTH,
      payload: body,
    });

  it('is not watched, and refuses what the agent sends, until the page is open', async () => {
    assert.equal(await watched(), false);
    assert.equal(
      (await post({ steps: [{ step: 'open', state: 'running', ms: 0 }] })).statusCode,
      404,
    );
  });

  it('opening the live page makes it watched, and the steps are kept', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/live-data?jobs=${job}`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.equal(await watched(), true);
    assert.equal(
      (await post({ steps: [{ step: 'open', state: 'running', ms: 0 }] })).statusCode,
      204,
    );
    const data = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${job}`,
        headers: ADMIN,
      })
    ).json();
    assert.equal(data.live[job].steps[0].step, 'open');
  });

  it('closing the page stops it being watched', async () => {
    await ctx.db.query(`UPDATE jobs SET watched_at = now() - interval '1 minute' WHERE id = $1`, [
      job,
    ]);
    assert.equal(await watched(), false);
    assert.equal((await post({ steps: [{ step: 'x', state: 'done', ms: 1 }] })).statusCode, 404);
  });
});
