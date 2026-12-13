import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';

const failure = (i: number) => ({
  url: `https://tracker${i}.example.net/pixel`,
  failure: 'net::ERR_BLOCKED_BY_CLIENT',
});

describe('failed requests of a browser run', () => {
  let ctx: TestCtx;
  let id: string;
  const stored = async (uid: string) =>
    (await ctx.db.query('SELECT failed_requests, http_errors FROM runs WHERE uid = $1', [uid]))
      .rows[0];

  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    id = (
      await addCheckVia(ctx, {
        name: 'Shop',
        slug: 'shop',
        type: 'browser',
        target: 'https://shop.example.com',
        cfg_spec: 'shop.spec.ts',
      })
    )
      .split('/')
      .pop()!;
  });
  after(async () => {
    await ctx.close();
  });

  it('counts every failed request when the agent counted them, not just the few it listed', async () => {
    const uid = await runCheck(ctx, 'shop', {
      network: {
        requests: 400,
        failed: Array.from({ length: 25 }, (_, i) => failure(i)), // the list stops at 25
        httpErrors: [{ url: 'https://shop.example.com/missing', status: 404 }],
        failedTotal: 140,
        httpErrorsTotal: 3,
      },
    });
    assert.deepEqual(await stored(uid), { failed_requests: 140, http_errors: 3 });
  });

  it('falls back to the length of the list when an older agent sent no total', async () => {
    const uid = await runCheck(ctx, 'shop', {
      network: {
        requests: 10,
        failed: [failure(1), failure(2)],
        httpErrors: [{ url: 'https://x/', status: 500 }],
      },
    });
    assert.deepEqual(await stored(uid), { failed_requests: 2, http_errors: 1 });
  });

  it('does not trust a total that is not a sensible number', async () => {
    for (const bad of ['many', -5, null, Number.NaN, '']) {
      const uid = await runCheck(ctx, 'shop', {
        network: { requests: 5, failed: [failure(1)], failedTotal: bad },
      });
      assert.equal((await stored(uid)).failed_requests, 1, `a total of ${String(bad)} is ignored`);
    }
    const huge = await runCheck(ctx, 'shop', {
      network: { requests: 5, failed: [], failedTotal: 1e15 },
    });
    assert.ok((await stored(huge)).failed_requests <= 1_000_000, 'and one is never absurd');
  });

  it('gives the page the counts, so it can say how many failed and how many it lists', async () => {
    const uid = await runCheck(ctx, 'shop', {
      network: {
        requests: 400,
        failed: Array.from({ length: 25 }, (_, i) => failure(i)),
        httpErrors: [],
        failedTotal: 140,
        httpErrorsTotal: 0,
      },
      console: { errors: ['boom'], pageErrors: [] },
    });
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${id}/run-view?uid=${uid}`,
      headers: ADMIN,
    });
    const view = r.json();
    assert.deepEqual(view.counts, { failed: 140, http: 0, console: 1, page: 0 });
    assert.equal(view.errors.network.length, 25, 'the listed failures are the ones that were kept');
  });
});
