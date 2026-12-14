// The no-code runtime (tests/vantageprobe-steps.ts) against a page of the things that break simple playback: checkboxes hidden behind custom controls, a
// checkbox far below the fold, a dialog that only sometimes shows, controls that enable late, drag and drop, a file input, a value read from the page.
// Run: node recorder/test/steps.mjs   (needs Playwright with Chromium in tests/, and Node 22.18 or later; set CHROMIUM_PATH for another Chrome)
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || path.join(here, '..', '..', 'tests', 'node_modules', 'playwright'));
const { runSteps } = await import(path.join(here, '..', '..', 'tests', 'vantageprobe-steps.ts'));

const PAGE = `<!doctype html><body style="font-family:system-ui">
<label class="cb"><input type="checkbox" id="terms" style="display:none"><span style="display:inline-block;width:18px;height:18px;border:1px solid #444;vertical-align:middle"></span> I agree to the terms</label>
<p><input type="checkbox" id="news" style="position:absolute;opacity:0;width:0;height:0" tabindex="-1"><div id="news-box" onclick="news.checked=!news.checked" style="display:inline-block;padding:6px;border:1px solid #888">Send me the newsletter</div></p>
<p><label>Plain <input type="checkbox" id="plain"></label></p>
<div id="alloy"><label id="AL" style="display:flex;gap:8px;cursor:default"><div class="abox" onclick="ALbox.click()" style="width:18px;height:18px;border:1px solid #444"></div><div>Accept the privacy statement</div></label><input type="checkbox" id="ALbox" style="display:none"></div>
<p><input id="name" value="abc"> <button id="pay" disabled>Pay</button> <select id="sel" aria-label="Plan"><option>One</option><option selected>Two</option></select></p>
<p id="statusline">Loading</p><p><button id="later" hidden>Continue</button></p>
<div id="consent" hidden style="border:1px solid #c00;padding:8px">We use cookies <button id="accept" onclick="consent.hidden=true">Accept cookies</button></div>
<p><span id="order">Order #4821</span> <input id="out" aria-label="Reference"></p>
<p><div id="src" draggable="true" ondragstart="event.dataTransfer.setData('text','x')" style="display:inline-block;padding:10px;border:1px solid #06c">Drag me</div>
<div id="dst" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='Dropped'" style="display:inline-block;padding:10px;border:1px dashed #999">Drop here</div></p>
<p><input type="file" id="file" style="display:none" onchange="fname.textContent=this.files[0].name"><button onclick="file.click()">Choose file</button> <span id="fname"></span></p>
<p><button id="go" onclick="history.pushState({}, '', '/done')">Finish</button></p>
<div style="height:1800px"></div><label>Far away <input type="checkbox" id="far"></label>
<script>
setTimeout(()=>{statusline.textContent="Ready";later.hidden=false;pay.disabled=false},900);
setTimeout(()=>{consent.hidden=false},500);
</script></body>`;

const coreJs = fs.readFileSync(path.join(here, '..', 'core.js'), 'utf8');
const watchJs = fs.readFileSync(path.join(here, '..', 'watch.js'), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steps-'));
fs.mkdirSync(path.join(dir, 'files'));
fs.writeFileSync(path.join(dir, 'files', 'invoice.txt'), 'hello');
process.chdir(dir);

const srv = http.createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(PAGE); });
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${srv.address().port}/`;
const shots = [];
const picked = [];
const groups = [];
const monitor = { fallbacks: [], timed: (_n, fn) => fn(), shot: async (n) => void shots.push(n), picked: (p) => picked.push(p), group: (g) => groups.push(g) };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
const run = (steps) => runSteps(page, monitor, steps);
const state = (id) => page.evaluate((i) => document.getElementById(i).checked, id);
let page;
try {
  page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await page.goto(url);

  // checkboxes that are not what they look like
  await run([
    { action: 'check', name: 'Terms', targets: ['css=#terms'] },
    { action: 'check', name: 'Newsletter', targets: ['css=#news'], via: ['text=Send me the newsletter'] },
    { action: 'check', name: 'Plain', targets: ['label=Plain'] },
  ]);
  assert.deepEqual([await state('terms'), await state('news'), await state('plain')], [true, true, true], 'a hidden box, a box behind a custom control, a plain one');
  await run([{ action: 'check', targets: ['css=#terms'] }]);   // already checked: left as it is
  assert.equal(await state('terms'), true);
  await run([
    { action: 'uncheck', targets: ['css=#terms'] },
    { action: 'assertUnchecked', targets: ['css=#terms'] },
    { action: 'assertChecked', targets: ['css=#news'] },
  ]);
  assert.equal(await state('terms'), false);
  // far below the fold: it is scrolled to
  assert.equal(await page.evaluate(() => scrollY), 0);
  await run([{ action: 'check', targets: ['label=Far away'] }]);
  assert.equal(await state('far'), true);
  assert.ok((await page.evaluate(() => scrollY)) > 500, 'the page was scrolled to the box');
  // a box that does not respond is not taken for done
  await page.evaluate(() => { document.getElementById('plain').addEventListener('click', (e) => e.preventDefault()); });
  await assert.rejects(run([{ action: 'uncheck', name: 'Plain', targets: ['label=Plain'], timeout: 1 }]), /still checked/);

  // assertions and conditions, not sleeps
  await run([
    { action: 'waitVisible', name: 'Continue', targets: ['role=button[name="Continue"]'], timeout: 5 },
    { action: 'assertEnabled', targets: ['css=#pay'] },
    { action: 'assertValue', targets: ['css=#name'], value: 'abc' },
    { action: 'assertSelected', targets: ['label=Plan'], value: 'Two' },
    { action: 'assertVisible', targets: ['text=Ready'] },
    { action: 'waitText', value: 'Ready', timeout: 2 },
  ]);
  await assert.rejects(run([{ action: 'assertDisabled', targets: ['css=#pay'], timeout: 1 }]), /disabled/i);
  await assert.rejects(run([{ action: 'assertValue', targets: ['css=#name'], value: 'zzz', timeout: 1 }]));
  await run([
    { action: 'assertHidden', targets: ['css=#nothing-here'] },
    { action: 'waitHidden', targets: ['css=#nothing-here'], timeout: 1 },
  ]);
  await assert.rejects(run([{ action: 'assertHidden', targets: ['css=#order'], timeout: 1 }]));

  // a dialog that sometimes shows: dismissed when it does, and a bounded wait when it does not
  await page.reload();
  await run([{ action: 'dismissIfPresent', name: 'Cookies', targets: ['role=button[name="Accept cookies"]'], timeout: 3 }]);
  assert.equal(await page.evaluate(() => document.getElementById("consent").hidden), true, 'the dialog was dismissed');
  const t0 = Date.now();
  await run([{ action: 'dismissIfPresent', name: 'Newsletter pop-up', targets: ['text=Subscribe now'], timeout: 1 }]);
  assert.ok(Date.now() - t0 < 2500, `a dialog that is not there cost ${Date.now() - t0} ms`);

  // optional and retried steps
  await run([{ action: 'click', name: 'Maybe', targets: ['css=#missing'], timeout: 1, optional: true }, { action: 'assertVisible', targets: ['css=#order'] }]);
  await assert.rejects(run([{ action: 'click', name: 'Required', targets: ['css=#missing'], timeout: 1 }]));
  await page.reload();
  await run([{ action: 'click', name: 'Wait for it', targets: ['css=#later'], timeout: 0.5, retries: 3 }]);   // shows at 0.9 s: the second try finds it

  // a value read from the page and used later
  await run([
    { action: 'capture', targets: ['css=#order'], value: 'ORDER' },
    { action: 'fill', targets: ['label=Reference'], value: 'Ref {{capture.ORDER}}' },
  ]);
  assert.equal(await page.inputValue('#out'), 'Ref Order #4821');
  await assert.rejects(run([{ action: 'fill', targets: ['label=Reference'], value: '{{capture.NOPE}}' }]), /nothing was captured as NOPE/);

  // drag and drop, a file, the address, a screenshot after a step
  await run([{ action: 'dragTo', targets: ['text=Drag me'], to: ['text=Drop here'] }]);
  assert.equal(await page.textContent('#dst'), 'Dropped');
  await run([{ action: 'upload', targets: ['css=#file'], value: 'files/invoice.txt' }]);
  assert.equal(await page.textContent('#fname'), 'invoice.txt');
  await assert.rejects(run([{ action: 'upload', targets: ['css=#file'], value: '../outside.txt' }]), /outside the tests folder/);
  await run([
    { action: 'click', name: 'Finish', targets: ['role=button[name="Finish"]'], shot: true },
    { action: 'waitUrl', value: '/done' },
    { action: 'assertUrl', value: '/done' },
    { action: 'screenshot', name: 'Confirmation' },
  ]);
  assert.deepEqual(shots, ['Finish-after', 'Confirmation'], 'the screenshots were taken through the monitor');
  // groups are timed together, and each step says which target found its element
  groups.length = 0;
  picked.length = 0;
  await page.goto(url);
  await run([
    { action: 'assertVisible', name: 'Page', targets: ['css=#name'] },
    { action: 'fill', name: 'Name', targets: ['label=Not on the page', 'css=#name'], value: 'x', group: 'Edit' },
    { action: 'fill', name: 'Reference', targets: ['css=#out'], value: 'y', group: 'Edit' },
    { action: 'click', name: 'Plain', targets: ['css=#plain'] },
    { action: 'assertEnabled', targets: ['css=#pay'], group: 'Pay' },
  ]);
  assert.deepEqual(groups.map((g) => [g.group, g.steps]), [['Edit', 2], ['Pay', 1]]);
  assert.ok(groups.every((g) => g.ms >= 0));
  const used = Object.fromEntries(picked.map((p) => [p.step.replace(/^\d+ /, ''), [p.used, p.index]]));
  assert.deepEqual(used['Edit › Name'], ['css=#name', 1], 'the label that is not there was skipped for the next target');
  assert.deepEqual(used['Edit › Reference'], ['css=#out', 0]);
  // a step that fails still closes its group
  groups.length = 0;
  await assert.rejects(run([{ action: 'click', name: 'Nope', targets: ['css=#missing'], timeout: 1, group: 'Doomed' }]));
  assert.deepEqual(groups.map((g) => g.group), ['Doomed']);
  // part of a list of steps: the numbering stays
  picked.length = 0;
  await runSteps(page, monitor, [{ action: 'assertVisible', targets: ['css=#name'] }, { action: 'assertValue', name: 'Second', targets: ['css=#name'], value: 'x' }], { from: 1 });
  assert.deepEqual(picked.map((p) => p.step), ['0020 Second']);

  // recording a custom checkbox, then playing it back on a fresh page
  const recorded = [];
  const rec = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await rec.goto(url);
  await rec.exposeFunction('__vantageprobeRecorded', (step) => recorded.push(step));
  await rec.addScriptTag({ content: coreJs });
  await rec.addScriptTag({ content: watchJs });
  await rec.evaluate(() => { self.__w = self.__vantageprobeWatch({ enabled: () => true, send: (st) => window.__vantageprobeRecorded(st) }); });
  await rec.click('label.cb');               // a click on the label of a hidden checkbox
  await rec.click('#news-box');              // a click on a styled box that sets a hidden input itself
  await rec.click('#AL > div');              // a custom box inside a label that does not toggle the input when the label itself is clicked
  await rec.waitForSelector('#later', { state: 'visible' });
  const point = (sel) => rec.evaluate((q) => { const e = document.querySelector(q); window.__el = e; return !!e; }, sel);
  for (const [kind, sel] of [['checked', '#terms'], ['enabled', '#pay'], ['disabled', '#pay'], ['selected', '#sel'], ['value', '#name'], ['unchecked', '#plain'], ['url', 'body']]) {
    await point(sel);
    await rec.evaluate((k) => self.__w.assertState(k, window.__el), kind);
  }
  await new Promise((r) => setTimeout(r, 200));
  const byAction = (a) => recorded.filter((x) => x.action === a);
  const tick = byAction('check')[0];
  assert.ok(tick, `the tick was recorded: ${JSON.stringify(recorded)}`);
  assert.ok(tick.targets.includes('css=#terms'), `the box that is read is the hidden input itself: ${tick.targets}`);
  assert.ok(tick.via?.some((t) => t.includes('I agree')), `and the control that was clicked goes with it: ${JSON.stringify(tick.via)}`);
  for (const a of ['assertChecked', 'assertEnabled', 'assertDisabled', 'assertSelected', 'assertValue', 'assertUnchecked', 'assertUrl']) assert.equal(byAction(a).length, 1, a);
  assert.equal(byAction('assertSelected')[0].value, 'Two');
  assert.equal(byAction('assertValue')[0].value, 'abc');
  const alloy = byAction('check').find((x) => x.targets.includes('css=#ALbox'));
  assert.ok(alloy, `the custom box was recorded: ${JSON.stringify(recorded)}`);
  assert.ok(alloy.via?.length, 'with the control that was clicked');
  assert.match(alloy.via[0], /^css=#AL > div/, `the box that was clicked comes first, not the label around it: ${JSON.stringify(alloy.via)}`);
  await rec.close();
  // the recording plays back: on a fresh page, ending in the same state
  await page.goto(url);
  const replay = recorded.filter((x) => x.action !== 'assertDisabled' && x.action !== 'assertUnchecked');   // the page enabled #pay and `plain` was never ticked: those two held when they were recorded
  await runSteps(page, monitor, replay.filter((x) => x.action !== 'assertEnabled'));
  assert.equal(await state('terms'), true, 'the recorded tick is repeated on the hidden box');
  assert.equal(await state('ALbox'), true, 'and on the box whose label does not toggle it');

  // ---- a table that fills, a value that loads, and a screenshot that waits ----
  const DASH = `<!doctype html><body>
<iframe id="g" srcdoc='<div role="table" id="tbl" aria-label="Hosts"><div role="row"><div role="columnheader">Host</div><div role="columnheader">Up</div></div><div id="body"><div role="row"><div role="cell">Loading…</div></div></div></div><p id="stat">—</p><script>setTimeout(function(){document.getElementById("body").innerHTML="<div role=row><div role=cell>web-1</div><div role=cell>up</div></div><div role=row><div role=cell>web-2</div><div role=cell>up</div></div>";document.getElementById("stat").textContent="1,234"},700)</script>'></iframe>
<table id="empty"><thead><tr><th>Name</th></tr></thead><tbody><tr><td>No data</td></tr></tbody></table>
<p id="forever">Loading…</p><p id="blank"></p>
<button id="save" onclick="setTimeout(function(){var p=document.createElement('p');p.id='saved';p.textContent='Saved';document.body.appendChild(p)},250)">Save</button>
<button id="slow" onclick="setTimeout(function(){var p=document.createElement('p');p.id='late';p.textContent='Done';document.body.appendChild(p)},1500)">Slow</button>
</body>`;
  await page.setContent(DASH);
  await run([
    { action: 'assertPopulated', name: 'Hosts table', targets: ['frame=#g >>> css=#tbl'], value: '2' },
    { action: 'assertLoaded', name: 'Total', targets: ['frame=#g >>> css=#stat'], value: '\\d' },
  ]);
  await assert.rejects(run([{ action: 'assertPopulated', targets: ['css=#empty'], timeout: 1 }]), /at least 1 row with data and found 0 .*No data/, 'a table that says "No data" is not populated');
  await assert.rejects(run([{ action: 'assertPopulated', targets: ['frame=#g >>> css=#tbl'], value: '5', timeout: 1 }]), /at least 5 rows with data and found 2/);
  await assert.rejects(run([{ action: 'assertLoaded', targets: ['css=#forever'], timeout: 1 }]), /still shows "Loading…"/, 'a value that is still loading is not there yet');
  await assert.rejects(run([{ action: 'assertLoaded', targets: ['css=#blank'], timeout: 1 }]), /shows nothing/);
  await assert.rejects(run([{ action: 'assertLoaded', targets: ['frame=#g >>> css=#stat'], value: '^9', timeout: 1 }]), /does not match/);

  // a screenshot is taken once the page has settled, not the moment the click was made
  const seen = [];
  const watching = { ...monitor, shot: async (n) => void seen.push([n, await page.evaluate(() => document.body.innerText)]) };
  await page.setContent(DASH);
  await runSteps(page, watching, [{ action: 'click', targets: ['css=#save'] }, { action: 'screenshot', name: 'After save' }]);
  assert.match(seen[0][1], /Saved/, 'the screenshot shows what the click caused');
  seen.length = 0;
  await page.setContent(DASH);
  await runSteps(page, watching, [{ action: 'click', targets: ['css=#slow'] }, { action: 'screenshot', name: 'Late', targets: ['css=#late'] }]);
  assert.match(seen[0][1], /Done/, 'a screenshot can wait for a named element');
  seen.length = 0;
  await page.setContent(DASH);
  const pauseFrom = Date.now();
  await runSteps(page, watching, [{ action: 'screenshot', name: 'Pause', value: '800' }]);
  assert.ok(Date.now() - pauseFrom >= 800, 'and for an extra pause');
  await runSteps(page, watching, [{ action: 'click', targets: ['css=#save'], shot: true }]);
  assert.match(seen.at(-1)[1], /Saved/, 'a screenshot after a step waits too');

  // the recorder turns a click on a table or a value into these checks without naming what is in them
  const rec2 = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const made = [];
  await rec2.setContent(`<!doctype html><body><table aria-label="Hosts" id="t"><thead><tr><th>Host</th></tr></thead><tbody><tr><td id="cell">web-1</td></tr></tbody></table><div id="total" data-testid="total">1,234</div></body>`);
  await rec2.exposeFunction('__vantageprobeRecorded', (step) => made.push(step));
  await rec2.addScriptTag({ content: coreJs });
  await rec2.addScriptTag({ content: watchJs });
  await rec2.evaluate(() => { self.__w = self.__vantageprobeWatch({ enabled: () => true, send: (st) => window.__vantageprobeRecorded(st) }); });
  await rec2.evaluate(() => self.__w.assertState('populated', document.getElementById('cell')));
  await rec2.evaluate(() => self.__w.assertState('loaded', document.getElementById('total')));
  await new Promise((r) => setTimeout(r, 100));
  const pop = made.find((x) => x.action === 'assertPopulated');
  assert.ok(pop, `a check that a table has data was recorded: ${JSON.stringify(made)}`);
  assert.ok(pop.targets.some((t) => /#t\b|table/.test(t)), `it points at the table, not the cell: ${pop.targets}`);
  assert.ok(!pop.targets.some((t) => /web-1/.test(t)), `and not by what is in it: ${pop.targets}`);
  const ld = made.find((x) => x.action === 'assertLoaded');
  assert.ok(ld, 'a check that a value has loaded was recorded');
  assert.ok(!ld.targets.some((t) => /1,234/.test(t)), `it does not name the value, which is what changes: ${ld.targets}`);
  await rec2.close();

  // a window that closes itself on the very click that was made in it: the click is reported as failed (the page is gone before it finishes), and it must not
  // be tried again on the page that opened the window, where its target does not exist
  const OPENER = `<!doctype html><body><button id="open" onclick="window.open('/closer')">Open</button><p id="who">not yet</p><script>window.addEventListener('message', (e) => { document.getElementById('who').textContent = e.data; });</script></body>`;
  const CLOSER = `<!doctype html><body><button id="done" onmousedown="opener.postMessage('Signed in', '*'); window.close()">Done</button></body>`;
  const popSrv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url === '/closer' ? CLOSER : OPENER); });
  await new Promise((ok) => popSrv.listen(0, '127.0.0.1', ok));
  const popUrl = `http://127.0.0.1:${popSrv.address().port}/`;
  await page.goto(popUrl);
  const afterClose = Date.now();
  await run([
    { action: 'click', name: 'Open the window', targets: ['css=#open'] },
    { action: 'click', name: 'Done', targets: ['role=button[name="Done"]'] },
    { action: 'assertText', name: 'Back on the page that opened it', targets: ['css=#who'], value: 'Signed in' },
  ]);
  assert.ok(Date.now() - afterClose < 20_000, 'a click that closes its own window is done, not waited on for the time limit');
  popSrv.close();
  console.log('steps: ok');
} finally {
  await browser.close();
  srv.close();
}
