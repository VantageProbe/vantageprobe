// What the inspector says about an element the person points at: its name, how a step would find it, its state, and never a password's value.
// Run: node recorder/test/inspect.mjs   (needs Playwright with Chromium installed in tests/; set CHROMIUM_PATH for another Chrome)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || path.join(here, '..', '..', 'tests', 'node_modules', 'playwright'));
const core = fs.readFileSync(path.join(here, '..', 'core.js'), 'utf8');
const watch = fs.readFileSync(path.join(here, '..', 'watch.js'), 'utf8');

const PAGE = `<!doctype html><body style="margin:0"><button id="buy" data-testid="buy-now" style="position:absolute;left:20px;top:20px;width:120px;height:40px">Buy now</button>
<input id="pw" type="password" value="hunter2" aria-label="Password" style="position:absolute;left:20px;top:100px;width:200px;height:30px">
<input id="agree" type="checkbox" checked aria-label="I agree" style="position:absolute;left:20px;top:160px">
<button id="off" disabled style="position:absolute;left:200px;top:20px;width:80px;height:40px">Off</button></body>`;

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
try {
  const page = await browser.newPage();
  await page.setContent(PAGE);
  await page.addScriptTag({ content: core });
  await page.addScriptTag({ content: watch });
  const at = (x, y) =>
    page.evaluate(([px, py]) => {
      const w = self.__vantageprobeWatch({ enabled: () => false, send: () => undefined });
      const el = w.at(px, py);
      return el ? w.describeAt(el) : null;
    }, [x, y]);

  const buy = await at(50, 40);
  assert.equal(buy.tag, 'button');
  assert.equal(buy.name, 'Buy now');
  assert.equal(buy.text, 'Buy now');
  assert.equal(buy.visible, true);
  assert.equal(buy.enabled, true);
  assert.equal(buy.attrs['data-testid'], 'buy-now');
  assert.ok(buy.targets.length >= 1 && buy.targets[0].startsWith('testid=buy-now'), 'a test id is the first way to find it: ' + buy.targets);
  assert.ok(buy.box.w === 120 && buy.box.h === 40, 'where it is: ' + JSON.stringify(buy.box));

  const pw = await at(50, 115);
  assert.equal(pw.tag, 'input');
  assert.equal(pw.attrs.type, 'password');
  assert.ok(!JSON.stringify(pw).includes('hunter2'), 'a password is never read');

  const agree = await at(24, 165);
  assert.equal(agree.checked, true);

  const off = await at(220, 40);
  assert.equal(off.enabled, false);
  console.log('inspect: ok');
} finally {
  await browser.close();
}
