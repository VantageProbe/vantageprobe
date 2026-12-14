import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { http3Fact } from '../src/pages.exchange';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';

describe('HTTP/3 on an HTTPS check', () => {
  it('says whether it answers on UDP, and what it means when it is offered but does not', () => {
    const ok = String(
      http3Fact({
        advertised: true,
        answered: true,
        versions: ['QUIC v1', 'QUIC v2'],
        rtt_ms: 12.4,
      }),
    );
    assert.match(ok, /answers on UDP/);
    assert.match(ok, /QUIC v1, QUIC v2 · 12\.4 ms/);
    assert.match(ok, /offered in Alt-Svc/);
    const blocked = String(
      http3Fact({ advertised: true, answered: false, note: 'no QUIC answer within 2s' }),
    );
    assert.match(blocked, /chip bad/);
    assert.match(blocked, /browsers fall back to HTTP\/2/);
    assert.match(
      String(http3Fact({ advertised: false, answered: true, versions: ['QUIC v1'] })),
      /browsers will not try it/,
    );
    assert.match(String(http3Fact({ advertised: true })), /offered in Alt-Svc/);
    assert.equal(http3Fact(undefined), '');
    assert.doesNotMatch(
      String(http3Fact({ answered: false, note: '<script>x</script>' })),
      /<script>/,
    );
  });

  describe('the check form', () => {
    let ctx: TestCtx;
    before(async () => {
      ctx = await makeApp();
    });
    after(async () => {
      await ctx.close();
    });
    it('keeps the choice and refuses anything else', async () => {
      await addCheckVia(ctx, {
        name: 'Site',
        slug: 'site',
        target: 'https://example.com/',
        cfg_http3: 'require',
      });
      const cfg = (await ctx.db.query(`SELECT config FROM checks WHERE slug = 'site'`)).rows[0]
        .config;
      assert.equal(cfg.http3, 'require');
      const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
      const form = (await ctx.app.inject({ url: `/checks/${id}/edit`, headers: ADMIN })).body;
      assert.match(form, /<option value="require" selected>/);
      await addCheckVia(ctx, { name: 'Plain', slug: 'plain', target: 'https://example.org/' });
      assert.equal(
        (await ctx.db.query(`SELECT config FROM checks WHERE slug = 'plain'`)).rows[0].config.http3,
        undefined,
      );
      const bad = await ctx.app.inject({
        method: 'POST',
        url: '/checks',
        headers: { ...ADMIN, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          name: 'Bad',
          slug: 'bad',
          type: 'http',
          target: 'https://example.net/',
          interval_seconds: '60',
          timeout_seconds: '30',
          cfg_http3: 'always',
        }).toString(),
      });
      assert.match(bad.body, /HTTP\/3 is off, report or require/);
    });
  });
});
