import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';

/** The labels in the Settings bar of a page, and the one marked as on screen. */
function bar(body: string): { tabs: string[]; on: string | undefined } {
  const at = body.indexOf('aria-label="Settings"');
  if (at < 0) return { tabs: [], on: undefined };
  const nav = body.slice(at, body.indexOf('</nav>', at));
  const tabs = [...nav.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => m[1]);
  const on = /class="on"[^>]*>([^<]+)</.exec(nav)?.[1];
  return { tabs, on };
}

describe('Settings tabs', () => {
  let ctx: TestCtx;
  const get = async (url: string, headers = ADMIN) =>
    (await ctx.app.inject({ method: 'GET', url, headers })).body;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('show one part at a time, with that part marked', async () => {
    const first = await get('/settings');
    assert.deepEqual(bar(first).tabs.slice(0, 4), ['People', 'Roles', 'API tokens', 'Storage']);
    assert.equal(bar(first).on, 'People');
    assert.match(first, /class="on" aria-current="page"/, 'the marked tab is announced, unescaped');
    assert.match(first, /People in /);
    assert.doesNotMatch(first, /API tokens for /);

    const tokens = await get('/settings?tab=tokens');
    assert.equal(bar(tokens).on, 'API tokens');
    assert.match(tokens, /API tokens for /);
    assert.doesNotMatch(tokens, /People in /);

    const account = await get('/settings?tab=account');
    assert.equal(bar(account).on, 'Your account');
    assert.match(account, /Your account/);
    // a part that is not there falls back to the first
    assert.equal(bar(await get('/settings?tab=nonsense')).on, 'People');
  });

  it('carry on to Roles and the model connection, which have pages of their own', async () => {
    assert.equal(bar(await get('/settings/roles')).on, 'Roles');
    assert.equal(bar(await get('/settings/ai')).on, 'Model connection');
  });

  it('bring a saved form back to its own tab', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/settings/email',
      headers: { ...ADMIN, ...form },
      payload: enc({ email: 'admin@example.com' }),
    });
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /^\/settings\?tab=account&/);
  });

  it('show a viewer only what they may open', async () => {
    const { tabs } = bar(await get('/settings', VIEWER));
    assert.ok(!tabs.includes('API tokens') && !tabs.includes('Storage') && !tabs.includes('Teams'));
  });

  it('give each group of related pages one sidebar entry and a tab bar', async () => {
    const side = (body: string) => body.slice(body.indexOf('<nav'), body.indexOf('</nav>'));
    const groups: [string, string[]][] = [
      ['Agents', ['/agents', '/map', '/mesh']],
      ['Alerts', ['/alerts', '/insights', '/maintenance']],
      ['Dashboards', ['/dashboards', '/boards']],
      ['Service levels', ['/slos', '/sla']],
      ['Sharing', ['/status-pages', '/snapshots']],
      ['Library', ['/tests', '/variables', '/variables/connections', '/secrets']],
    ];
    for (const [label, pages] of groups) {
      for (const url of pages) {
        const body = await get(url);
        const nav = side(body);
        const entries = [...nav.matchAll(/<a href="([^"]+)" class="(on)?"/g)];
        const mine = entries.filter((m) => pages.includes(m[1]));
        assert.equal(mine.length, 1, `${url}: one sidebar entry for ${label}`);
        assert.equal(mine[0][2], 'on', `${url}: ${label} is highlighted`);
        assert.match(nav, new RegExp(`<span>${label}</span>`), `${url}: named ${label}`);
        assert.match(body, new RegExp(`aria-label="${label}"`), `${url}: tab bar`);
        for (const other of pages) {
          assert.match(body, new RegExp(`<a href="${other}"[^>]*>`), `${url}: tab to ${other}`);
        }
      }
    }
  });

  it('keep the audit log and API reference as tabs of Settings', async () => {
    const side = (body: string) => body.slice(body.indexOf('<nav'), body.indexOf('</nav>'));
    for (const url of ['/audit', '/api-docs', '/settings']) {
      const body = await get(url);
      const nav = side(body);
      assert.doesNotMatch(nav, /<a href="\/audit"/, `${url}: no separate Audit log entry`);
      assert.doesNotMatch(nav, /<a href="\/api-docs"/, `${url}: no separate API entry`);
      assert.match(nav, /<a href="\/settings" class="on"/, `${url}: Settings is highlighted`);
      assert.equal(bar(body).tabs.includes('Audit log'), true, `${url}: Audit log tab`);
      assert.equal(bar(body).tabs.includes('API reference'), true, `${url}: API reference tab`);
    }
    assert.equal(bar(await get('/audit')).on, 'Audit log');
    assert.equal(bar(await get('/api-docs')).on, 'API reference');
  });
});
