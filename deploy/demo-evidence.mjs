#!/usr/bin/env node
// Makes the sample evidence the demo data attaches to its failed browser run (controlplane/demo-assets/failure-run): a real Playwright report,
// trace, video and screenshots from a test that fails against a small local shop. Nothing leaves this machine.
//
//   cd tests && npm ci && npx playwright install chromium && cd ..
//   node deploy/demo-evidence.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tests = path.join(root, 'tests');
const outRoot = fs.mkdtempSync('/tmp/vantageprobe-demo-evidence-');
const dest = path.join(root, 'controlplane', 'demo-assets', 'failure-run');

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px system-ui;margin:0;color:#1d2433}header{display:flex;gap:18px;padding:14px 24px;border-bottom:1px solid #dde1e8;align-items:center}header b{margin-right:auto}
main{max-width:720px;margin:28px auto;padding:0 24px}a{color:#2a5bd7}button{font:inherit;padding:8px 16px;border-radius:8px;border:0;background:#2a5bd7;color:#fff}
.alert{padding:12px 16px;border-radius:8px;background:#fdecea;color:#8a1f17}</style><link rel="stylesheet" href="/app.css"></head><body>
<header><b>Demo Shop</b><a href="/">Home</a><a href="/products/sku-1042">Product</a><a href="/cart">Cart</a></header><main>${body}</main></body></html>`;
const routes = {
  '/': () => page('Demo Shop', '<h1>Welcome</h1><p>A small shop used to make sample monitoring evidence.</p><p><a href="/products/sku-1042">Widget, model 1042</a></p>'),
  '/products/sku-1042': () => page('Widget 1042', '<h1>Widget, model 1042</h1><p id="price">$41.20</p><p>A sturdy widget.</p><button>Add to cart</button>'),
  '/cart': () => page('Your cart', '<h1>Your cart</h1><div class="alert" role="alert">We could not load your cart right now. Please try again later.</div>'),
  '/app.css': () => '/* styles live in the page */',
};
const server = http.createServer((req, res) => {
  const f = routes[req.url.split('?')[0]];
  if (!f) { res.writeHead(404); res.end('not found'); return; }
  setTimeout(() => { res.writeHead(200, { 'content-type': req.url.endsWith('.css') ? 'text/css' : 'text/html' }); res.end(f()); }, 60 + Math.floor(Math.random() * 90));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const spec = path.join(tests, 'zz-demo-shop.spec.ts');
fs.writeFileSync(spec, `import { test, expect } from './monitor-fixture';

test.use({ monitorMeta: { id: 'demo-shop-checkout', name: 'Demo shop checkout', suite: 'demo', target: 'localhost:${port}' } });

test('shopper can add a widget to the cart and reach checkout', async ({ page, monitor }) => {
  const { timed, shot, capturePerf } = monitor;
  await timed('0010 Open home page', async () => { await page.goto('/'); await capturePerf('home'); await shot('home'); });
  await timed('0020 Open product page', async () => {
    await page.goto('/products/sku-1042');
    await expect(page.locator('#price')).toHaveText('$41.20');
    await capturePerf('product');
  });
  await timed('0030 Add to cart', async () => { await page.getByRole('button', { name: 'Add to cart' }).click(); });
  await timed('0040 Open cart and see checkout', async () => {
    await page.goto('/cart');
    await expect(page.getByTestId('checkout-button'), 'Checkout button should be available').toBeVisible({ timeout: 4000 });
    await shot('cart');
  });
  await shot('99-final');
});
`);
try {
  execFileSync('npx', ['playwright', 'test', 'zz-demo-shop.spec.ts'], { cwd: tests, stdio: 'inherit', env: { ...process.env, MONITOR_BASE_URL: `http://127.0.0.1:${port}`, MONITOR_OUT_DIR: outRoot, MONITOR_RUN_ID: 'run', MONITOR_VIDEO: 'on' } });
} catch { /* the test is meant to fail */ }
finally { fs.rmSync(spec, { force: true }); server.close(); }
const made = path.join(outRoot, 'run');
if (!fs.existsSync(path.join(made, 'results.json'))) { console.error('no report was produced'); process.exit(1); }
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(made, dest, { recursive: true });
console.log(`wrote ${dest}`);
