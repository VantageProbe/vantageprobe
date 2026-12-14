// The recorder and the runtime against a real public site built for practising browser tests (https://playwright-playground.com): real clicks and typing
// are recorded with the recorder's own scripts, then replayed in a fresh browser with the real test runtime, and what the page says afterwards is checked.
// Needs the network. It is skipped, and says so, when the site cannot be reached, or when VANTAGEPROBE_PLAYGROUND=0.
// Run: node recorder/test/playground.mjs   (needs Playwright with Chromium in tests/, and Node 22.18 or later; set CHROMIUM_PATH for another Chrome)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = process.env.PLAYGROUND_URL || 'https://playwright-playground.com';
if (process.env.VANTAGEPROBE_PLAYGROUND === '0') {
  console.log('playground: skipped (VANTAGEPROBE_PLAYGROUND=0)');
  process.exit(0);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || path.join(here, '..', '..', 'tests', 'node_modules', 'playwright'));
const { runSteps } = await import(path.join(here, '..', '..', 'tests', 'vantageprobe-steps.ts'));
const coreJs = fs.readFileSync(path.join(here, '..', 'core.js'), 'utf8');
const watchJs = fs.readFileSync(path.join(here, '..', 'watch.js'), 'utf8');

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
// reachable? asked with the browser itself, which follows the machine's proxy settings the way the tests do
try {
  const probe = await browser.newPage();
  await probe.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await probe.close();
} catch (e) {
  await browser.close();
  console.log(`playground: skipped (${SITE} is not reachable: ${String(e.message).split('\n')[0]})`);
  process.exit(0);
}
const monitor = { fallbacks: [], timed: (_n, fn) => fn(), shot: async () => undefined, picked: () => undefined };
process.env.VANTAGEPROBE_SECRET_PASSWORD = 'Alligator3';   // a typed password is recorded as {{secret.PASSWORD}}, never as the password
const failures = [];
const bodyText = (p) => p.locator('main').innerText();

/** Record what `drive` does on a page, then play it back on a fresh page and let `verify` look at the result. */
async function scenario(name, route, drive, verify, { assertion } = {}) {
  const began = Date.now();
  const recorded = [];
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  try {
    await context.exposeBinding('__rec', (_s, step) => void recorded.push(step));
    await context.addInitScript({ content: `${coreJs};${watchJs};self.__w = self.__vantageprobeWatch({ enabled: () => true, send: (s) => window.__rec(s) });` });
    const rec = await context.newPage();
    await rec.goto(SITE + route, { waitUntil: 'networkidle' });
    await drive(rec);
    await rec.waitForTimeout(300);
    const steps = [{ action: 'goto', name: 'Open the page', value: SITE + route }, ...recorded];
    if (assertion) await assertion(rec, steps);
    // played back in a browser that remembers nothing
    const fresh = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const page = await fresh.newPage();
    const picked = [];
    await runSteps(page, { ...monitor, picked: (p) => picked.push(p) }, steps);
    await verify(page, steps);
    await fresh.close();
    console.log(`  ok   ${name} (${steps.length - 1} recorded steps, ${Date.now() - began} ms)`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL ${name}: ${String(e.message).split('\n').slice(0, 6).join('\n       ')}`);
    console.log('       recorded: ' + JSON.stringify(recorded.map((s) => `${s.action} ${s.targets?.[0] ?? ''}${s.value ? ' = ' + s.value : ''}${s.via ? ' via ' + s.via[0] : ''}`)));
  } finally {
    await context.close();
  }
}

console.log(`playground: ${SITE}`);
try {
  await scenario('checkboxes: tick two boxes', '/basic/checkboxes',
    async (p) => { await p.getByLabel('Subscribe to newsletter').check(); await p.getByLabel('Accept terms and conditions').check(); },
    async (p) => { const t = await bodyText(p); assert.match(t, /Newsletter: checked/); assert.match(t, /Terms: checked/); });

  await scenario('checkboxes: untick again', '/basic/checkboxes',
    async (p) => { const n = p.getByLabel('Subscribe to newsletter'); await n.check(); await n.uncheck(); await p.getByLabel('Accept terms and conditions').check(); },
    async (p) => { const t = await bodyText(p); assert.match(t, /Newsletter: unchecked/); assert.match(t, /Terms: checked/); });

  await scenario('radio buttons: choose one', '/basic/radio-buttons',
    async (p) => { await p.getByLabel('Firefox').check(); },
    async (p) => assert.match(await bodyText(p), /Selected browser: Firefox/i));

  await scenario('inputs: type into text, email, password and number fields', '/basic/inputs',
    async (p) => {
      await p.getByPlaceholder('Enter username').fill('ana');
      await p.getByPlaceholder('email@example.com').fill('ana@corp.example');
      await p.getByPlaceholder('Enter password').fill('hunter2');
    },
    async (p) => { const t = await bodyText(p); assert.match(t, /ana@corp\.example/); assert.equal(await p.getByPlaceholder('Enter username').inputValue(), 'ana'); });

  await scenario('dropdown: native select, chosen with the keyboard', '/basic/dropdown',
    async (p) => { await p.locator('select').first().focus(); await p.keyboard.type('Germany'); await p.getByRole('heading', { name: 'Languages' }).click(); },
    async (p) => assert.match(await bodyText(p), /Selected country: Germany/));

  await scenario('shop: the second of several identical Add to cart buttons', '/shop',
    async (p) => { await p.getByRole('button', { name: 'Add to cart' }).nth(1).click(); },
    async (p) => {
      await p.getByRole('link', { name: 'Cart (1)' }).waitFor({ timeout: 8000 });   // the page updates a moment after the click
      assert.match(await p.locator('body').innerText(), /Added Compact HD TV to your cart/, 'the button that was clicked, not the first one');
    },
    { assertion: (_p, steps) => assert.ok(steps.some((x) => x.targets?.some((t) => / >> nth=1$/.test(t))), 'the position is kept: ' + JSON.stringify(steps.map((x) => x.targets))) });

  await scenario('shop: the third button too, and a second item', '/shop',
    async (p) => { await p.getByRole('button', { name: 'Add to cart' }).nth(2).click(); await p.getByRole('button', { name: 'Add to cart' }).nth(0).click(); },
    async (p) => { await p.getByRole('link', { name: 'Cart (2)' }).waitFor({ timeout: 8000 }); });

  await scenario('modal: open, type, save', '/dialogs/modal',
    async (p) => { await p.getByRole('button', { name: 'Rename project' }).click(); await p.getByLabel('Project name').fill('Quarterly plan'); await p.getByRole('button', { name: 'Save' }).click(); },
    async (p) => assert.match(await bodyText(p), /Quarterly plan/));

  await scenario('the last field typed before finishing is not lost', '/basic/inputs',
    async (p) => { await p.getByPlaceholder('Enter username').fill('ana'); await p.getByPlaceholder('email@example.com').fill('ana@corp.example'); await p.waitForTimeout(1300); },
    async (p) => { assert.equal(await p.getByPlaceholder('email@example.com').inputValue(), 'ana@corp.example'); },
    { assertion: (_p, steps) => assert.equal(steps.filter((x) => x.action === 'fill').length, 2, 'both fields were recorded: ' + JSON.stringify(steps.map((x) => x.name))) });

  await scenario('login form: sign in with the demo credentials', '/forms/login',
    async (p) => { await p.getByPlaceholder('Enter username').fill('TedBuckland'); await p.getByPlaceholder('Enter password').fill('Alligator3'); await p.getByRole('button', { name: 'Login' }).click(); },
    async (p) => assert.doesNotMatch(await bodyText(p), /invalid|incorrect/i));
} finally {
  await browser.close();
}
if (failures.length) {
  console.log(`playground: ${failures.length} failed`);
  process.exit(1);
}
console.log('playground: ok');
