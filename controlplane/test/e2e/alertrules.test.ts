/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

describe('the alert rule form and the alert page, in a real browser', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  before(async () => {
    ctx = await makeApp({}, async () => ({ ok: true, status: 200 }));
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
    await ctx.db.query(`UPDATE checks SET tags = '{production}' WHERE slug = 'checkout'`);
    for (const [name, url] of [
      ['ops', 'https://hooks.test/ops'],
      ['chat', 'https://hooks.test/chat'],
    ])
      await ctx.app.inject({
        method: 'POST',
        url: '/alerts/channels',
        headers: { ...ADMIN, ...form },
        payload: enc({ name, kind: 'webhook', url }),
      });
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('builds a rule from a template, shows only the fields that apply, and says in words what it does', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/alerts/rules/new`);

    // a template fills the form in
    // the test browser sends its sign-in as a header on addresses it is given, not on links it follows, so links are opened by address
    const go = async (selector: string) =>
      page.goto(base + (await page.getAttribute(selector, 'href')));
    await go('a.rtile:has-text("Slower than usual")');
    assert.equal(await page.inputValue('input[name=name]'), 'Slower than usual');
    assert.equal(await page.inputValue('select[name=kind]'), 'duration_anomaly');
    assert.match(await page.textContent('#rulesays'), /slower than usual/i);

    // only the field of the chosen scope shows
    const visible = async (s: string) => await page.locator(`[data-scope=${s}]`).isVisible();
    assert.deepEqual(
      [await visible('check'), await visible('tag'), await visible('type')],
      [false, false, false],
    );
    await page.selectOption('#rscope', 'tag');
    assert.deepEqual(
      [await visible('check'), await visible('tag'), await visible('type')],
      [false, true, false],
    );
    await page.selectOption('#rscope', 'type');
    assert.deepEqual(
      [await visible('check'), await visible('tag'), await visible('type')],
      [false, false, true],
    );
    await page.selectOption('#rscope', 'check');
    assert.equal(await visible('check'), true);

    // the limit goes away for a rule that needs none, and the sentence follows what is typed
    await page.selectOption('#rkind', 'consecutive_failures');
    assert.equal(await page.locator('#rthr').isVisible(), false);
    await page.fill('input[name=consecutive]', '3');
    assert.match(await page.textContent('#rulesays'), /fails 3 times in a row/);
    await page.selectOption('#rkind', 'duration_over_ms');
    await page.fill('input[name=threshold]', '800');
    assert.match(await page.textContent('#rulesays'), /800/);
    assert.match(await page.textContent('#rulesays'), /3 runs/);

    // several channels, a tag scope, saved
    await page.selectOption('#rscope', 'tag');
    await page.fill('input[name=tag]', 'production');
    await page.check('input[name=channels] >> nth=0');
    await page.check('input[name=channels] >> nth=1');
    await page.fill('input[name=name]', 'Production slow');
    await page.click('button.pri:text-matches("Add rule")');
    await page.waitForURL((u: URL) => u.pathname === '/alerts');
    const row = (await ctx.db.query(`SELECT * FROM alert_rules WHERE name = 'Production slow'`))
      .rows[0];
    assert.equal(row.tag, 'production');
    assert.equal(row.check_id, null);
    assert.equal(row.kind, 'duration_over_ms');
    assert.equal(
      (
        await ctx.db.query(
          'SELECT count(*)::int AS n FROM alert_rule_channels WHERE rule_id = $1',
          [row.id],
        )
      ).rows[0].n,
      1,
      'one is the main channel, the other an extra',
    );
    assert.ok(row.channel_id);

    // it is in the list, can be opened, and shows what was saved
    assert.ok(await page.locator('tr.rulerow', { hasText: 'Production slow' }).isVisible());
    await go('tr.rulerow:has-text("Production slow") a:has-text("Edit")');
    assert.equal(await page.inputValue('#rscope'), 'tag');
    assert.equal(await page.inputValue('input[name=tag]'), 'production');
    assert.equal(await page.locator('input[name=channels]:checked').count(), 2);
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('refuses a rule with no name and keeps what was typed', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
    const page = await context.newPage();
    await page.goto(`${base}/alerts/rules/new`);
    await page.evaluate(() =>
      document.querySelector('input[name=name]')!.removeAttribute('required'),
    );
    await page.selectOption('#rkind', 'duration_over_ms');
    await page.fill('input[name=threshold]', '1234');
    await page.click('button.pri:text-matches("Add rule")');
    assert.match(await page.textContent('.err'), /needs a name/);
    assert.equal(await page.inputValue('input[name=threshold]'), '1234');
    await context.close();
  });

  it('filters the list, changes several rules at once, and acknowledges an alert with a note', async () => {
    await ctx.db.query('DELETE FROM alert_rules');
    const ch = (await ctx.db.query(`SELECT id FROM alert_channels WHERE name = 'ops'`)).rows[0].id;
    for (const n of ['Checkout down', 'Search slow', 'Billing down'])
      await ctx.app.inject({
        method: 'POST',
        url: '/alerts/rules',
        headers: { ...ADMIN, ...form },
        payload: enc({
          name: n,
          scope: 'all',
          kind: 'consecutive_failures',
          consecutive: '1',
          channels: ch,
          enabled: 'on',
        }),
      });
    await runCheck(ctx, 'checkout', { status: 'failed', error: 'connection refused' });
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/alerts`);
    assert.equal(await page.locator('tr.rulerow:visible').count(), 3);
    await page.fill('[data-filter]', 'down');
    assert.equal(await page.locator('tr.rulerow:visible').count(), 2);
    // "all" is every rule that shows, and one that is filtered away is not chosen any more
    const ticked = () => page.locator('tr.rulerow input[name=ids]:checked').count();
    await page.check('[data-bulkall]');
    assert.equal(await ticked(), 2);
    await page.fill('[data-filter]', 'nothing is called this');
    assert.equal(await ticked(), 0);
    await page.fill('[data-filter]', '');

    // select all, turn off
    await page.check('[data-bulkall]');
    assert.equal(await ticked(), 3);
    await page.selectOption('#bulk select[name=action]', 'disable');
    await page.click('#bulk button');
    await page.waitForURL((u: URL) => u.pathname === '/alerts');
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules WHERE enabled')).rows[0].n,
      0,
    );
    // delete asks first
    await page.check('[data-bulkall]');
    await page.selectOption('#bulk select[name=action]', 'delete');
    await page.click('#bulk button');
    await page.locator('dialog[open]', { hasText: 'Delete 3 ' }).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM alert_rules')).rows[0].n,
      3,
      'cancelling the question deletes nothing',
    );
    await context.close();

    // acknowledge with a note from the alert's own page
    // turning the rules off closed the alert; turned on again, the next failing run raises it
    await ctx.db.query('UPDATE alert_rules SET enabled = true');
    await runCheck(ctx, 'checkout', { status: 'failed', error: 'connection refused' });
    const ctx2 = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const p2 = await ctx2.newPage();
    await p2.goto(`${base}/alerts`);
    await p2.goto(
      base + (await p2.getAttribute('table.firing a:has-text("Checkout down")', 'href')),
    );
    await p2.fill('input[name=note]', 'Rolling back the deploy');
    await p2.click('form[action="/alerts/ack"] button.pri');
    await p2.waitForURL(/\/alerts\/state\//);
    assert.match(await p2.textContent('main'), /Rolling back the deploy/);
    assert.match(await p2.textContent('main'), /Reminders and escalation have stopped/);
    await ctx2.close();
  });
});
