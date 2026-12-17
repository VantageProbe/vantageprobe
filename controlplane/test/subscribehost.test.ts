import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { _resetSubscribeLimits } from '../src/subscribe';
import { clearStatusCache } from '../src/statuspage';

type Mail = { to: string; subject: string; text: string };

// The confirmation link must come from PUBLIC_URL, never from the Host header the visitor typed.
for (const publicUrl of ['', 'https://mon.example.com']) {
  describe(`subscribe confirmation links with PUBLIC_URL ${publicUrl ? 'set' : 'empty'}`, () => {
    let ctx: TestCtx;
    const mails: Mail[] = [];
    before(async () => {
      ctx = await makeApp(
        { publicUrl },
        async () => ({ ok: true, status: 200 }),
        async (m: Mail) => {
          mails.push(m);
        },
      );
      const post = (url: string, payload: Record<string, string>) =>
        ctx.app.inject({
          method: 'POST',
          url,
          headers: { ...ADMIN, ...form },
          payload: enc(payload),
        });
      await post('/status-pages', { title: 'Acme', slug: 'acme' });
      const id = (await ctx.db.query(`SELECT id FROM status_pages`)).rows[0].id;
      await post(`/status-pages/${id}`, { title: 'Acme', published: 'on' });
    });
    after(() => ctx.close());
    it('never puts the Host header in the link', async () => {
      _resetSubscribeLimits();
      clearStatusCache();
      mails.length = 0;
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/status/acme/subscribe',
        headers: { ...form, host: 'evil.example' },
        payload: enc({ email: 'ann@example.com' }),
      });
      assert.equal(r.statusCode, 200);
      for (const m of mails) assert.doesNotMatch(m.text, /evil\.example/);
      if (publicUrl) {
        assert.equal(mails.length, 1);
        assert.match(mails[0].text, /https:\/\/mon\.example\.com\/status\/acme\/confirm\//);
      } else {
        assert.equal(mails.length, 0);
        const g = await ctx.app.inject({ method: 'GET', url: '/status/acme/subscribe' });
        assert.match(g.body, /not set up/);
      }
    });
  });
}
