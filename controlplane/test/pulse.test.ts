import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks } from './dom';

describe('the page pulse that keeps pages up to date', () => {
  let ctx: TestCtx;
  let id: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const token = async (path: string) =>
    (await get(`/ui/pulse?path=${encodeURIComponent(path)}`)).json().token as string | null;

  before(async () => {
    ctx = await makeApp();
    await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Home',
        slug: 'home',
        type: 'http',
        target: 'https://example.com',
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'home'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('changes its answer for a check when a new result arrives, and only then', async () => {
    const before = await token(`/checks/${id}`);
    assert.equal(typeof before, 'string');
    assert.equal(
      await token(`/checks/${id}`),
      before,
      'asking again with nothing new gives the same answer',
    );
    await runCheck(ctx, 'home', { duration_ms: 120 });
    const after = await token(`/checks/${id}`);
    assert.notEqual(after, before);
    assert.equal(await token(`/checks/${id}`), after);
  });

  it('answers for the team-wide pages with the newest result and the alerts that are firing', async () => {
    const list = await token('/checks');
    assert.equal(typeof list, 'string');
    assert.equal(await token('/'), list, 'the overview and the list watch the same things');
    await runCheck(ctx, 'home', { duration_ms: 130 });
    assert.notEqual(await token('/checks'), list);
    assert.equal(typeof (await token('/runs')), 'string');
    assert.equal(typeof (await token('/alerts')), 'string');
  });

  it('says who is online for the agents page, not when each last called', async () => {
    const first = await token('/agents');
    await ctx.db.query(`UPDATE agents SET last_seen = now() WHERE NOT system`);
    assert.equal(await token('/agents'), first, 'a new last-seen time is not a change');
    await ctx.db.query(`UPDATE agents SET last_seen = now() - interval '1 hour' WHERE NOT system`);
    assert.notEqual(await token('/agents'), first, 'going quiet is');
  });

  it('has nothing to say about pages that do not change or checks that are not this team’s', async () => {
    assert.equal(await token('/settings'), null);
    assert.equal(await token('/checks/new'), null);
    assert.equal(await token('/nowhere/at/all'), null);
    assert.equal(await token('/checks/not-an-id'), null);
    assert.equal(await token('/checks/00000000-0000-4000-8000-000000000000'), null);
    assert.equal(await token(''), String(await token('/')), 'an empty path is the overview');
  });

  it('is for signed-in people only, and is never cached', async () => {
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/ui/pulse?path=/' })).statusCode,
      401,
    );
    assert.equal((await get('/ui/pulse?path=/')).headers['cache-control'], 'no-store');
  });

  it('is switched on for the pages that refresh themselves and off elsewhere', async () => {
    for (const path of ['/', '/checks', '/runs', '/agents', '/alerts']) {
      const page = (await get(path)).body;
      assertHas(page, 'meta[name="pulse"]', undefined, `${path} watches for changes`);
      assertHas(page, 'script[src^="/assets/pulse.js"]');
    }
    for (const path of ['/settings', '/api']) {
      const page = (await get(path)).body;
      assertLacks(page, 'meta[name="pulse"]', undefined, `${path} does not refresh itself`);
      assertLacks(page, 'script[src^="/assets/pulse.js"]');
    }
  });
});
