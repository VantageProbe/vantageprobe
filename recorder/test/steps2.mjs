// The newer steps of the no-code runtime (tests/vantageprobe-steps.ts) in a real browser: an authenticator code, a list that allows several choices,
// scrolling, a JavaScript check, an API call with the page's cookies, a request the page makes, a downloaded file, and a test that includes another.
// Run: node recorder/test/steps2.mjs   (needs Playwright with Chromium in tests/, and Node 22.18 or later; set CHROMIUM_PATH for another Chrome)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || path.join(here, '..', '..', 'tests', 'node_modules', 'playwright'));
const { runSteps, totp, parseRequest, parseRequestCheck, parseMessageCode, codeIn } = await import(path.join(here, '..', '..', 'tests', 'vantageprobe-steps.ts'));

// RFC 6238 appendix B: the SHA1 key "12345678901234567890" at 59 s is 94287082 (8 digits)
const RFC_KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
assert.equal(totp(`otpauth://totp/x?secret=${RFC_KEY}&digits=8`, 59_000).code, '94287082');
assert.equal(totp(`otpauth://totp/x?secret=${RFC_KEY}&digits=8`, 1111111109_000).code, '07081804');
assert.equal(totp(RFC_KEY, 59_000).code, '287082', 'six digits by default');
assert.equal(totp(RFC_KEY, 59_000).leftMs, 1_000);
assert.throws(() => totp('not base32!'), /base32/);
assert.deepEqual(parseRequest('POST /api/items\nContent-Type: application/json\n\n{"a":1}'), { method: 'POST', url: '/api/items', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
assert.deepEqual(parseRequest('https://x.example/health'), { method: 'GET', url: 'https://x.example/health', headers: {} });
assert.equal(parseRequestCheck('api/cart 201').status, 201);
assert.ok(parseRequestCheck('/cart\\?id=\\d+/').match('https://x/cart?id=42'));
assert.deepEqual(parseMessageCode('sms-login'), { inbox: 'sms-login', pattern: null });
assert.equal(parseMessageCode('mail /token (\\w+)/i').pattern.flags, 'i');
assert.throws(() => parseMessageCode('Not An Inbox'), /inbox name/);
assert.equal(codeIn('Your code is 482913. Call 555-1234 for help', null), '482913');
assert.equal(codeIn('PIN 0042 expires in 10 minutes', null), '0042');
assert.equal(codeIn('Order 2026-12-09 shipped', null), null, 'dates are not codes');
assert.equal(codeIn('token: AB12CD', /token: (\w+)/), 'AB12CD');

let lastCode = '';
const inboxMsgs = [{ id: 1, from: '+100', subject: '', text: 'Old code 111111' }];
const PAGE = `<!doctype html><body>
<form id="f" onsubmit="event.preventDefault(); fetch('/verify?code='+code.value).then(r=>r.text()).then(t=>result.textContent=t)">
<label>Code <input id="code" autocomplete="one-time-code"></label><button>Verify</button></form><p id="result"></p>
<label>Regions <select id="regions" multiple><option>Europe</option><option>Asia</option><option>Americas</option></select></label>
<p><button id="load" onclick="fetch('/api/cart?id=7').then(r=>r.json()).then(j=>{window.cart=j;items.textContent=j.items})">Load cart</button> <span id="items"></span></p>
<p><a id="dl" href="/report.csv" download>Export</a></p>
<div style="height:2400px"></div><p id="footer">Footer</p>
</body>`;
const srv = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  if (u.pathname === '/verify') { lastCode = u.searchParams.get('code'); r.end(lastCode === totp(RFC_KEY).code ? 'verified' : 'wrong'); return; }
  if (u.pathname.startsWith('/inbox/')) {
    r.setHeader('content-type', 'application/json');
    if (q.headers.authorization !== 'Bearer ik-test') { r.statusCode = 401; r.end('{"error":"bad key"}'); return; }
    if (u.pathname !== '/inbox/sms-login/messages') { r.statusCode = 404; r.end('{"error":"there is no inbox called that"}'); return; }
    const after = Number(u.searchParams.get('after'));
    const messages = inboxMsgs.filter((m) => m.id > after).reverse();
    r.end(JSON.stringify({ latest: inboxMsgs.at(-1)?.id ?? 0, messages }));
    return;
  }
  if (u.pathname === '/verify-sms') { r.end(u.searchParams.get('code') === '715204' ? 'verified' : 'wrong'); return; }
  if (u.pathname === '/api/cart') { r.setHeader('content-type', 'application/json'); r.end('{"items":3}'); return; }
  if (u.pathname === '/api/me') { r.statusCode = /session=ok/.test(q.headers.cookie ?? '') ? 200 : 401; r.end(r.statusCode === 200 ? 'me' : 'who?'); return; }
  if (u.pathname === '/api/items' && q.method === 'POST') { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { r.statusCode = JSON.parse(b).name ? 201 : 400; r.end(); }); return; }
  if (u.pathname === '/report.csv') { r.setHeader('content-type', 'text/csv'); r.setHeader('content-disposition', 'attachment; filename="report-2026.csv"'); r.end('a,b\n1,2\n'); return; }
  r.setHeader('content-type', 'text/html'); r.setHeader('set-cookie', 'session=ok; Path=/'); r.end(PAGE);
});
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${srv.address().port}/`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steps2-'));
process.chdir(dir);
fs.writeFileSync(path.join(dir, 'sign-in.steps.json'), JSON.stringify([{ action: 'goto', value: url }, { action: 'totp', name: 'Code', targets: ['label=Code'], value: '{{secret.MFA_KEY}}' }]));
fs.writeFileSync(path.join(dir, 'loop.steps.json'), JSON.stringify([{ action: 'include', value: 'loop' }]));
process.env.VANTAGEPROBE_SECRET_MFA_KEY = RFC_KEY;

const names = [];
const monitor = { fallbacks: [], timed: (n, fn) => (names.push(n), fn()), shot: async () => undefined };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
let page;
try {
  const ctx = await browser.newContext({ acceptDownloads: true });
  page = await ctx.newPage();
  const run = (steps) => runSteps(page, monitor, steps);

  // a shared sign-in, included: its steps run here, named under the step that includes them
  await run([{ action: 'include', name: 'Sign in', value: 'sign-in' }, { action: 'click', targets: ['role=button[name="Verify"]'] }, { action: 'assertText', targets: ['css=#result'], value: 'verified' }]);
  assert.equal(lastCode, totp(RFC_KEY).code);
  assert.ok(names.some((n) => /^0010 Sign in › 0020 Code$/.test(n)), names.join(' | '));
  await assert.rejects(run([{ action: 'include', value: 'loop' }]), /more than 5 deep/);
  await assert.rejects(run([{ action: 'include', value: 'nope' }]), /no test called nope/);

  // several options of one list
  await run([{ action: 'select', targets: ['label=Regions'], value: 'Europe\nAmericas' }]);
  assert.deepEqual(await page.$eval('#regions', (s) => [...s.selectedOptions].map((o) => o.text)), ['Europe', 'Americas']);

  // a request the page makes, and its answer read in the page
  await run([
    { action: 'click', targets: ['role=button[name="Load cart"]'] },
    { action: 'assertRequest', name: 'Cart API', value: 'api/cart 200' },
    { action: 'assertScript', name: 'Three items', value: 'window.cart && window.cart.items === 3' },
    { action: 'assertScript', value: 'const n = Number(document.querySelector("#items").textContent); return n > 0;' },
  ]);
  await assert.rejects(run([{ action: 'click', targets: ['role=button[name="Load cart"]'] }, { action: 'assertRequest', value: 'api/cart 500', timeout: 1 }]), /answered 200/);
  await assert.rejects(run([{ action: 'assertRequest', value: '/never', timeout: 1 }]), /the page made none/);
  await assert.rejects(run([{ action: 'assertScript', value: 'window.cart.items > 5', timeout: 1 }]), /came out false/);
  await assert.rejects(run([{ action: 'assertScript', value: 'window.nothing.here', timeout: 1 }]), /the script failed/);

  // calls with the browser's cookies
  await run([{ action: 'request', name: 'Who am I', value: 'GET /api/me' }, { action: 'request', value: 'POST /api/items\nContent-Type: application/json\n\n{"name":"x"}' }]);
  await assert.rejects(run([{ action: 'request', value: 'POST /api/items\n\n{}' }]), /answered HTTP 400/);

  // a downloaded file
  await run([{ action: 'click', targets: ['role=link[name="Export"]'] }, { action: 'assertDownload', value: 'report' }]);
  await assert.rejects(run([{ action: 'assertDownload', timeout: 1 }]), /no file was downloaded/, 'each download is checked once');

  // scrolling
  await run([{ action: 'scroll', value: 'bottom' }]);
  assert.ok((await page.evaluate(() => window.scrollY)) > 1000);
  await run([{ action: 'scroll', value: 'top' }, { action: 'scroll', targets: ['css=#footer'] }]);
  assert.ok(await page.$eval('#footer', (e) => e.getBoundingClientRect().top < innerHeight));
  // a code sent by text: only a message that came after the steps began counts
  process.env.VANTAGEPROBE_INBOX_URL = `${url}inbox`;
  process.env.VANTAGEPROBE_INBOX_KEY = 'ik-test';
  await page.setContent('<label>SMS code <input id="sms"></label>');
  setTimeout(() => inboxMsgs.push({ id: 2, from: '+100', subject: '', text: 'Your sign-in code is 715204' }), 2500);
  await run([{ action: 'messageCode', targets: ['label=SMS code'], value: 'sms-login', timeout: 15 }]);
  assert.equal(await page.inputValue('#sms'), '715204');
  await assert.rejects(run([{ action: 'messageCode', targets: ['label=SMS code'], value: 'sms-login', timeout: 1 }]), /no message came to the inbox sms-login/, 'the code from before is not used again');
  await assert.rejects(run([{ action: 'messageCode', targets: ['label=SMS code'], value: 'email-login', timeout: 1 }]), /no inbox called that/);
  setTimeout(() => inboxMsgs.push({ id: 3, from: '+100', subject: '', text: 'Welcome aboard' }), 200);
  await assert.rejects(run([{ action: 'messageCode', targets: ['label=SMS code'], value: 'sms-login', timeout: 3 }]), /1 message came to sms-login, none with a code/);
  process.env.VANTAGEPROBE_INBOX_KEY = 'wrong';
  await assert.rejects(run([{ action: 'messageCode', targets: ['label=SMS code'], value: 'sms-login', timeout: 1 }]), /bad key/);
  delete process.env.VANTAGEPROBE_INBOX_URL;
  await assert.rejects(run([{ action: 'messageCode', targets: ['label=SMS code'], value: 'sms-login', timeout: 1 }]), /cannot read message inboxes/);
  console.log('steps2: all passed');
} finally {
  await browser.close();
  srv.close();
}
