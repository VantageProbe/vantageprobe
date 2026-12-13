// A recorded step must reach the element that was recorded, never a look-alike. Opens a form built to confuse (Name beside Last name, Email beside
// Email address, a hidden duplicate, two identical buttons), asks the recorder's own script for the targets of each field, and replays them with the
// real test runtime (tests/vantageprobe-steps.ts, read by Node's type stripping) in a real Chromium.
// Run: node recorder/test/targets.mjs   (needs Playwright with Chromium installed in tests/, and Node 22.18 or later; set CHROMIUM_PATH for another Chrome)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || path.join(here, '..', '..', 'tests', 'node_modules', 'playwright'));
const { runSteps } = await import(path.join(here, '..', '..', 'tests', 'vantageprobe-steps.ts'));
const core = fs.readFileSync(path.join(here, '..', 'core.js'), 'utf8');

const PAGE = `<!doctype html><body><form onsubmit="return false">
<p><label for="ln">Last name</label><input id="ln"></p>
<p><label for="fn">Name</label><input id="fn"></p>
<p><label for="em2">Email address (work)</label><input id="em2" type="email"></p>
<p><label for="em">Email</label><input id="em" type="email"></p>
<p><label for="ph">Phone</label><input id="ph"></p>
<p><label for="co">Company <span aria-hidden="true">*</span></label><input id="co"></p>
<p><label for="ct">Country:&nbsp;*</label><input id="ct"></p>
<div style="display:none"><label for="fn2">Name</label><input id="fn2"></div>
<button type="button" id="del1">Delete</button> <button type="button" id="del2">Delete</button>
<button type="button" id="cp">Send a copy</button>
</form></body>`;

const monitor = { fallbacks: [], timed: (_n, fn) => fn(), shot: async () => undefined };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
try {
  const page = await browser.newPage();
  await page.setContent(PAGE);
  await page.addScriptTag({ content: core });
  const targetsOf = (id) => page.evaluate((i) => self.__vantageprobeCore.candidates(document.getElementById(i)), id);
  const values = { fn: 'Ana', ln: 'Garcia', em: 'ana@corp.example', em2: 'ana@work.example', ph: '555 0100', co: 'Acme', ct: 'France' };

  // what the recorder produces: each field's own, exact targets, every one finding only that field
  const steps = [];
  for (const id of Object.keys(values)) {
    const targets = await targetsOf(id);
    assert.ok(targets.length >= 2, `${id}: a target and a fallback`);
    for (const t of targets) {
      const found = await page.evaluate(([x]) => self.__vantageprobeCore.find(document, x).map((e) => e.id), [t]);
      assert.deepEqual(found, [id], `${id}: ${t} finds this field and no other`);
    }
    steps.push({ action: 'fill', name: `Type into ${id}`, targets, value: values[id] });
  }
  assert.equal((await targetsOf('fn'))[0], 'role=textbox[name="Name"]');
  assert.equal((await targetsOf('em'))[0], 'role=textbox[name="Email"]');

  // a required-field asterisk that assistive technology does not read is not part of the name the browser gives the field
  assert.equal((await targetsOf('co'))[0], 'role=textbox[name="Company"]');

  // replayed with the real runtime, every value lands where it was typed, and quickly: no step waits on a target while another is there
  const began = Date.now();
  await runSteps(page, monitor, steps);
  assert.ok(Date.now() - began < 4000, `a form of ${steps.length} fields filled in ${Date.now() - began} ms`);
  for (const [id, v] of Object.entries(values)) assert.equal(await page.inputValue(`#${id}`), v, `${id} got its own value`);

  // a target that never matches (written before, or the label read differently) costs under a second, not the whole wait
  await page.evaluate(() => (document.getElementById('co').value = ''));
  monitor.fallbacks.length = 0;
  const slow = Date.now();
  await runSteps(page, monitor, [{ action: 'fill', name: 'Company', targets: ['role=textbox[name="Company *"]', 'label=Company *', 'css=#co'], value: 'Acme' }]);
  assert.ok(Date.now() - slow < 2500, `a mismatched first target took ${Date.now() - slow} ms`);
  assert.equal(await page.inputValue('#co'), 'Acme');
  assert.equal(monitor.fallbacks.length, 1, 'and the fallback that worked is reported');

  // targets written the old way (a part of the label, read loosely) no longer reach a neighbour
  await page.evaluate(() => document.querySelectorAll('input').forEach((i) => (i.value = '')));
  await runSteps(page, monitor, [
    { action: 'fill', targets: ['role=textbox[name="Name"]'], value: 'A' },
    { action: 'fill', targets: ['label=Email'], value: 'B' },
    { action: 'fill', targets: ['placeholder=none', 'label=Last name'], value: 'C' },
  ]);
  assert.deepEqual(await page.evaluate(() => ['fn', 'ln', 'em', 'em2'].map((i) => document.getElementById(i).value)), ['A', 'C', 'B', '']);
  // a looser target still works when nothing matches it exactly
  await runSteps(page, monitor, [{ action: 'click', targets: ['text=Send a'] }]);

  // two identical buttons: acting on "the first" is refused, a target that is only one of them is used
  await assert.rejects(runSteps(page, monitor, [{ action: 'click', name: 'Delete', targets: ['text=Delete'] }]), /more than one element matches text=Delete \(2 matches\)/);
  monitor.fallbacks.length = 0;
  await runSteps(page, monitor, [{ action: 'click', name: 'Delete', targets: ['text=Delete', 'css=#del2'] }]);
  assert.equal(monitor.fallbacks.length, 1, 'the fallback that worked is reported');

  // the recorder gives the second button a target of its own
  const del2 = await targetsOf('del2');
  assert.ok(!del2.includes('text=Delete'), `an ambiguous target is not offered: ${del2}`);
  assert.ok(del2.some((t) => t.startsWith('css=')));
  // several buttons with the same name (a wizard with a button in each section): the recorder keeps the role and name and says which one, before any css
  const GO = 'Continue to Payment &amp; Summary';
  await page.setContent(`<!doctype html><body>
    <section><h2>Guest</h2><div><button id="b0" onclick="window.hit='b0'">${GO}</button></div></section>
    <section style="display:none"><button id="hidden" onclick="window.hit='hidden'">${GO}</button></section>
    <section><h2>Rooms</h2><div><div><button id="b1" onclick="window.hit='b1'">${GO}</button></div></div></section>
    <section><h2>Extras</h2><button id="b2" onclick="window.hit='b2'">${GO}</button> <button id="other">Back</button></section>`);
  await page.addScriptTag({ content: core });
  const want = 'role=button[name="Continue to Payment & Summary"]';
  const steps2 = [];
  for (const [id, n] of [['b0', 0], ['b1', 1], ['b2', 2]]) {
    const t = await targetsOf(id);
    assert.equal(t[0], `${want} >> nth=${n}`, `${id}: the role and name are kept, with its place among the visible ones (the hidden button does not count): ${t}`);
    assert.ok(t.includes(`text=Continue to Payment & Summary >> nth=${n}`) || t.some((x) => x.startsWith('css=')), `${id}: ${t}`);
    assert.ok(!t.includes(want), `${id}: the plain role, which finds three, is not offered`);
    assert.ok(t.some((x) => x.startsWith('css=')), `${id}: and a css path is still the last resort`);
    steps2.push({ action: 'click', name: `Continue ${id}`, targets: t });
  }
  assert.equal((await targetsOf('other'))[0], 'role=button[name="Back"]', 'a name that is unique stays plain, with no position');
  // replayed with the real runtime, each click lands on the button that was clicked
  for (const [i, id] of ['b0', 'b1', 'b2'].entries()) {
    await page.evaluate(() => { window.hit = ''; });
    await runSteps(page, monitor, [steps2[i]]);
    assert.equal(await page.evaluate(() => window.hit), id, `${id} was the one clicked`);
  }
  // written by hand: the plain role is ambiguous and the position picks one; counts are of visible buttons, in page order
  await assert.rejects(runSteps(page, monitor, [{ action: 'click', targets: [want], timeout: 1 }]), /more than one element matches.*nth=/s);
  await page.evaluate(() => { window.hit = ''; });
  await runSteps(page, monitor, [{ action: 'click', targets: [`${want} >> nth=2`] }]);
  assert.equal(await page.evaluate(() => window.hit), 'b2');
  await assert.rejects(runSteps(page, monitor, [{ action: 'click', targets: [`${want} >> nth=5`], timeout: 1 }]));

  // every target that is saved can be read: an id with characters css treats specially (a colon, as some frameworks make them) is escaped, and a long
  // structural path is not kept beside a name or label that already finds the element
  const deep = '<div></div><div>' ;
  await page.setContent(`<!doctype html><body><div id="shop:cart"><div><span><button type="button" onclick="window.hit='calc'">Calculate Freight</button></span></div></div>
    <main>${deep}${deep}<div><div></div><div><div></div><div><section></section><section><p></p><p><button type="button" onclick="window.hit='deep'">Place order</button></p></section></div></div></div></div></main>
    <mc:item><button type="button" onclick="window.hit='ns'">Namespaced</button></mc:item>
    <ul><li><a href="#a">One</a></li><li><a href="#b">Two</a></li></ul><p id="anon"><span>just text</span></p></body>`);
  await page.addScriptTag({ content: core });
  const calc = await page.evaluate(() => self.__vantageprobeCore.candidates(document.querySelector('#shop\\:cart button')));
  assert.equal(calc[0], 'role=button[name="Calculate Freight"]');
  for (const t of calc) {
    const found = await page.evaluate(([x]) => self.__vantageprobeCore.find(document, x), [calc[calc.length - 1]]);
    assert.ok(found !== null, `${t} can be read`);
    await page.locator(t.replace(/^css=/, 'css=')).count();   // Playwright parses it too: this throws on a malformed one
  }
  assert.ok(calc.every((t) => !t.endsWith(':')), `no half-written selector: ${calc}`);
  assert.ok(calc.every((t) => !t.startsWith('css=') || t.length <= 4 + 72), `no long structural path beside a name that is enough: ${calc}`);
  const placed = await page.evaluate(() => self.__vantageprobeCore.candidates(document.querySelector('main button')));
  assert.equal(placed[0], 'role=button[name="Place order"]');
  assert.ok(placed.every((t) => !t.startsWith('css=') || t.length <= 4 + 72), `a long structural path is not kept beside a name: ${placed}`);
  // a tag with a colon in it (a namespaced element, <mc:item>) is not a selector until it is escaped: the path is still valid
  const ns = await page.evaluate(() => self.__vantageprobeCore.candidates(document.querySelector('mc\\:item button')));
  for (const t of ns) await page.locator(t).count();   // Playwright parses each one
  await runSteps(page, monitor, [{ action: 'click', targets: ['css=mc\\:item > button'] }]);
  assert.equal(await page.evaluate(() => window.hit), 'ns');
  // with nothing better, a structural path is still offered, and it works
  const anon = (await page.evaluate(() => self.__vantageprobeCore.candidates(document.querySelector('#anon span'))));
  assert.ok(anon.some((t) => t.startsWith('css=')), `a path is kept when it is all there is: ${anon}`);
  await runSteps(page, monitor, [{ action: 'click', targets: anon }, { action: 'click', targets: calc }]);
  assert.equal(await page.evaluate(() => window.hit), 'calc');
  // a malformed target is dropped on the way in, and one that arrives by hand can never decide a step whose other targets are fine
  await page.evaluate(() => { window.hit = ''; });
  await runSteps(page, monitor, [{ action: 'click', targets: ['role=button[name="Calculate Freight"]', 'css=div:', 'role=banana apple'] }]);
  assert.equal(await page.evaluate(() => window.hit), 'calc', 'a broken fallback after a good target changes nothing');
  await page.evaluate(() => { window.hit = ''; });
  await runSteps(page, monitor, [{ action: 'click', targets: ['css=div:', 'role=button[name="Gone"]', 'role=button[name="Calculate Freight"]'], timeout: 5 }]);
  assert.equal(await page.evaluate(() => window.hit), 'calc', 'a broken target first is skipped, and the ones after it still run');
  await page.evaluate(() => { window.hit = ''; });
  await runSteps(page, monitor, [{ action: 'click', targets: ['role=banana apple', 'role=button[name="Calculate Freight"]'], timeout: 5 }]);
  assert.equal(await page.evaluate(() => window.hit), 'calc', 'a role that cannot be read does not stop the targets after it');
  await assert.rejects(
    runSteps(page, monitor, [{ action: 'click', targets: ['css=div:', 'role=button[name="Gone"]'], timeout: 1 }]),
    /nothing on the page matched role=button\[name="Gone"\].*not valid selectors: css=div:/s,
  );
  await assert.rejects(runSteps(page, monitor, [{ action: 'click', targets: ['css=div:'], timeout: 1 }]), /not valid selectors/);
  console.log('targets: ok');
} finally {
  await browser.close();
}
