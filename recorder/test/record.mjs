// Loads the extension into real Chromium, records a real session on a local page, and checks the steps and their targets.
// Run: node test/record.mjs   (needs Playwright and a Chromium; set CHROMIUM_PATH if it is not the default)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
import http from 'node:http';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = `<!doctype html><title>Shop</title><body>
<h1>Acme shop</h1>
<form id="login" onsubmit="event.preventDefault();document.getElementById('hi').hidden=false">
  <label for="em">Email</label><input id="em" type="email" name="email" placeholder="you@example.com">
  <label for="pw">Password</label><input id="pw" type="password" name="password">
  <select id="c" aria-label="Country"><option>France</option><option>Japan</option></select>
  <label><input type="checkbox" id="t"> I agree</label>
  <button type="submit" data-testid="signin"><svg width="8" height="8"><circle r="3"/></svg> Sign in</button>
</form>
<p id="hi" hidden>Welcome back, Ana</p>
<a href="#x" id="react-aria-84721">Pricing</a></body>`;
const srv = http.createServer((_q, r) => r.end(PAGE)).listen(0);
const url = `http://127.0.0.1:${srv.address().port}/`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
const ctx = await chromium.launchPersistentContext(profile, { headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--headless=new', '--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
try {
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const page = await ctx.newPage(); await page.goto(url);
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' }))[0].id, url);
  const ask = (m) => sw.evaluate((m) => chrome.runtime.sendMessage(m), m);
  // start the way the popup does
  await sw.evaluate(async ({ tabId, url }) => { await new Promise((res) => chrome.storage.session.set({ recording: { recording: true, tabId, steps: [{ action: 'goto', name: 'Open the page', value: url }], base: new URL(url).origin } }, res)); await chrome.tabs.sendMessage(tabId, { type: 'state', recording: true }); }, { tabId, url });

  await page.click('#em'); await page.keyboard.type('ana@corp.example'); await page.click('#pw'); await page.keyboard.type('hunter2-secret');
  await page.focus('#c'); await page.keyboard.press('ArrowDown');   // real, trusted input: what a person does
  await page.click('#t'); await page.click('button[type=submit] svg');   // click the icon inside the button
  await page.click('#react-aria-84721');
  await page.click('#em'); await page.keyboard.type('x'); await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  await page.evaluate(() => getSelection().selectAllChildren(document.getElementById('hi')));
  const got = await sw.evaluate(async () => (await chrome.storage.session.get('recording')).recording.steps);
  const brief = got.map((s) => `${s.action}${s.value ? ' ' + s.value : ''} | ${(s.targets || [])[0] ?? ''}`);
  console.log(brief.join('\n'));
  const A = got.map((s) => s.action);
  assert.deepEqual(A.slice(0, 7), ['goto', 'fill', 'fill', 'select', 'check', 'click', 'click']);
  assert.equal(got[1].value, 'ana@corp.example'); assert.match(got[1].targets[0], /^label=Email$|^role=textbox\[name="Email"\]$/);
  assert.ok(got[1].targets.some((t) => t === 'placeholder=you@example.com') && got[1].targets.some((t) => t === 'css=#em'));
  assert.equal(got[2].value, '{{secret.PASSWORD}}', 'a password is never stored'); assert.ok(!JSON.stringify(got).includes('hunter2'));
  assert.equal(got[3].value, 'Japan'); assert.equal(got[3].targets[0], 'role=combobox[name="Country"]');
  assert.equal(got[5].targets[0], 'testid=signin', 'the icon click targets the button, by test id first');
  assert.ok(got[5].targets.some((t) => t === 'role=button[name="Sign in"]'), 'and by role and name');
  assert.ok(!got[6].targets.some((t) => t.includes('84721')), 'a generated id is not used as a target');
  assert.equal(got[6].targets[0], 'role=link[name="Pricing"]');
  assert.deepEqual(A.slice(-2), ['fill', 'press']);
  console.log('recorder: ok');
} finally { await ctx.close(); srv.close(); }
