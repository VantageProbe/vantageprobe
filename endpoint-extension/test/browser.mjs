// Loads the extension into real Chromium against a fake agent bridge and a local site, and checks what is measured and what is sent.
// Run: node endpoint-extension/test/browser.mjs   (needs Playwright and a Chromium; CHROMIUM_PATH if it is not the default)
//
// The browser asks a person before an extension may see a domain, and a test cannot answer; so the copy of the extension that is loaded here has the
// one host permission localhost in its manifest (the agent's bridge is on 127.0.0.1, which the extension has no permission for, as in real use). Everything else (what is counted, what is sent, what is left out) is the real code.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
import http from 'node:http';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'appext-'));
for (const f of ['core.js', 'background.js', 'popup.html', 'popup.css', 'popup.js']) fs.copyFileSync(path.join(src, f), path.join(ext, f));
const manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['*://localhost/*']; // test only: stands for the person pressing Allow
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));

// a site that is the chosen app: a page, a quick call, a slow call and a failing one
const site = http.createServer((q, r) => {
  if (q.url === '/') return r.setHeader('content-type', 'text/html').end(`<!doctype html><title>App</title><body>app<script>
    fetch('/api/ok'); fetch('/api/slow'); fetch('/api/fail');
    fetch('http://127.0.0.1:${otherPort()}/elsewhere', { mode: 'no-cors' });</script>`);
  if (q.url === '/api/slow') return setTimeout(() => r.end('slow'), 400);
  if (q.url === '/api/fail') return r.writeHead(500).end('no');
  r.end('ok');
}).listen(0, '127.0.0.1');
// another domain the person did not choose
const other = http.createServer((_q, r) => r.end('other')).listen(0, '127.0.0.1');
function otherPort() { return other.address().port; }

// the agent's bridge, as far as the extension can tell
const got = { status: 0, posts: [], origins: new Set() };
const bridge = http.createServer((q, r) => {
  const origin = q.headers.origin || '';
  got.origins.add(origin);
  r.setHeader('Access-Control-Allow-Origin', origin);
  r.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  r.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (q.method === 'OPTIONS') return r.writeHead(204).end();
  if (q.url === '/v1/status') { got.status++; return r.setHeader('content-type', 'application/json').end(JSON.stringify({ agent: 'vantageprobe-endpoint', version: 't', domains: ['localhost'] })); }
  if (q.url === '/v1/observations' && q.method === 'POST') {
    let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { got.posts.push(JSON.parse(b)); r.setHeader('content-type', 'application/json').end('{"accepted":1}'); });
    return;
  }
  r.writeHead(404).end();
}).listen(0, '127.0.0.1');
for (const srv of [bridge, site, other]) if (!srv.listening) await new Promise((res) => srv.once('listening', res));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'appext-prof-'));
const ctx = await chromium.launchPersistentContext(profile, { headless: false, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--headless=new', '--no-sandbox'], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
try {
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  await sw.evaluate((port) => chrome.storage.local.set({ bridgePort: port }), bridge.address().port);
  await sw.evaluate(() => { loaded = null; return load(); });
  await sw.evaluate(() => tick()); // learns which domains the team chose
  assert.ok(got.status >= 1, 'it asked the agent which domains');

  const page = await ctx.newPage();
  await page.goto(`http://localhost:${site.address().port}/`);
  await page.waitForTimeout(1500);

  // the minute is over: one tick later, what was measured is sent
  await sw.evaluate(() => { const real = Date.now; Date.now = () => real() + 120_000; return tick().finally(() => { Date.now = real; }); });
  const minutes = got.posts.flatMap((p) => p.minutes);
  assert.ok(minutes.length >= 1, 'something was sent: ' + JSON.stringify(got.posts));
  const m = minutes.find((x) => x.domain === 'localhost');
  assert.ok(m, JSON.stringify(minutes));
  assert.ok(m.requests >= 4, `the page and its three calls: ${m.requests}`);
  assert.ok(m.errors >= 1, 'the 500 is a failure');
  assert.ok(m.pages >= 1, 'a page load');
  // one 400 ms call among a handful of quick ones: the slow end is interpolated between them, so it is well above the typical
  assert.ok(m.ttfb_p50 >= 0 && m.total_p95 >= 200 && m.total_p95 > m.total_p50 * 2, `the slow call shows: typical ${m.total_p50} ms, slow end ${m.total_p95} ms`);
  assert.ok(minutes.every((x) => x.domain === 'localhost'), 'only the chosen domain: ' + minutes.map((x) => x.domain));
  assert.ok(!JSON.stringify(got.posts).includes('/api/'), 'no address beyond the domain, no page');
  assert.ok([...got.origins].every((o) => o.startsWith('chrome-extension://')), 'it speaks as an extension: ' + [...got.origins]);
  // the bridge's own traffic is not measured
  assert.ok(m.requests < 10, `the extension did not count its own calls to the agent: ${m.requests}`);
  // the popup lists what the team chose and whether this browser may see it
  const popup = await ctx.newPage();
  const errors = [];
  popup.on('pageerror', (e) => errors.push(e.message));
  await sw.evaluate(() => chrome.storage.local.get('bridgePort')); // the popup reads the same port
  await popup.goto(new URL('popup.html', sw.url()).href);
  await popup.waitForSelector('#apps li');
  const row = await popup.textContent('#apps li');
  assert.match(row, /localhost/);
  assert.match(row, /measuring/, 'allowed in this test manifest');
  assert.match((await popup.textContent('#state')) ?? '', /Measuring the apps you allowed/);
  assert.deepEqual(errors, []);
  console.log('app experience extension: ok', JSON.stringify(m));
} finally { await ctx.close(); site.close(); other.close(); bridge.close(); }
