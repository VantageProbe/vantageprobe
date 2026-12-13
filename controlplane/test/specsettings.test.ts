import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { explain, parseSettings, settingsPanel } from '../src/specsettings';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { assertHas, assertLacks, assertText } from './dom';

const CONFIG = `export default defineConfig({
  timeout: 150_000,
  expect: { timeout: 10_000 },
  use: { actionTimeout: 30_000, navigationTimeout: 45_000, screenshot: 'off' },
});`;
const side = (o = {}) => ({ timeout_seconds: 300, visual: false, filmstrip: 'off' as const, ...o });

describe('reading the settings of a test and its configuration', () => {
  it('takes the limits from the configuration, and Playwright’s own where it says nothing', () => {
    const s = parseSettings("test('a', async () => {});", CONFIG);
    assert.deepEqual([s.test.ms, s.test.from], [150_000, 'playwright.config.ts']);
    assert.equal(s.action.ms, 30_000);
    assert.equal(s.navigation.ms, 45_000);
    assert.equal(s.expect.ms, 10_000, 'the expect limit is not mistaken for the test limit');
    assert.equal(s.screenshotOption, 'off');
    const bare = parseSettings("test('a', async () => {});", null);
    assert.deepEqual([bare.test.ms, bare.test.from], [30_000, "Playwright's default"]);
    assert.equal(bare.action.ms, null);
    assert.equal(bare.expect.ms, 5_000);
    assert.equal(bare.configFound, false);
  });

  it('lets the test file override the configuration, and counts slow as three times', () => {
    const s = parseSettings(
      "test.setTimeout(20_000);\ntest.use({ actionTimeout: 5_000 });\ntest('a', async () => { await shot('x'); });",
      CONFIG,
    );
    assert.deepEqual([s.test.ms, s.test.from], [20_000, 'the test file']);
    assert.deepEqual([s.action.ms, s.action.from], [5_000, 'the test file']);
    assert.equal(s.navigation.from, 'playwright.config.ts');
    assert.equal(s.usesShot, true);
    const slow = parseSettings('test.slow();\ntest.setTimeout(10000);', CONFIG);
    const e = explain(slow, side({ timeout_seconds: 300 }), 'a.spec.ts');
    assert.match(e.rows[1].value, /30 s/);
    assert.match(e.rows[1].source, /times three/);
    assert.equal(
      parseSettings('test.describe.configure({ mode: "serial", timeout: 45000 });', null).test.ms,
      45_000,
    );
  });
});

describe('which setting wins', () => {
  const st = parseSettings("test('a', async () => { await shot('x'); });", CONFIG);

  it('says the test’s own limit ends the run when the check allows more, and keeps the evidence', () => {
    const e = explain(st, side({ timeout_seconds: 300 }), 'a.spec.ts');
    assert.match(e.verdict, /ended after 150 s by the test itself/);
    assert.ok(!e.warnings.some((w) => /not above/.test(w)));
  });

  it('warns when the check’s limit is not above the test’s, since that run keeps nothing', () => {
    for (const t of [150, 100]) {
      const e = explain(st, side({ timeout_seconds: t }), 'a.spec.ts');
      assert.match(e.verdict, /stopped after \d+ s/);
      assert.ok(
        e.warnings.some((w) => /keeps nothing/.test(w) && /150 s/.test(w)),
        String(t),
      );
    }
  });

  it('keeps what the test asks for by default, and warns only when failure-only drops it', () => {
    const dflt = explain(st, side(), 'a.spec.ts');
    assert.ok(!dflt.warnings.some((w) => /dropped/.test(w)), 'nothing is dropped by default');
    const row = (e: ReturnType<typeof explain>) =>
      e.rows.find((r) => /Screenshots the test takes/.test(r.topic))!;
    assert.match(row(dflt).value, /as the test asks/);
    const failureOnly = explain(st, side({ screenshots: 'failure' }), 'a.spec.ts');
    assert.match(row(failureOnly).value, /only when the run fails/);
    assert.ok(
      failureOnly.warnings.some(
        (w) => /on purpose/.test(w) && /dropped/.test(w) && /As the test says/.test(w),
      ),
    );
    const compared = explain(st, side({ screenshots: 'failure', visual: true }), 'a.spec.ts');
    assert.ok(
      !compared.warnings.some((w) => /dropped/.test(w)),
      'a baseline comparison keeps them',
    );
    assert.match(row(compared).value, /compared with a baseline/);
    assert.match(
      dflt.rows.find((r) => /Filmstrip/.test(r.topic))!.value,
      /^off$/,
      'the filmstrip is a separate thing from the test’s screenshots, and off unless chosen',
    );
  });

  it('sees a screenshot a no-code test asks for, in a step or as a step of its own', () => {
    const uses = (spec: string) => parseSettings(spec, null).usesShot;
    assert.equal(uses('await shot("x")'), true);
    assert.equal(uses('const STEPS = [{"action":"click","shot": true}]'), true);
    assert.equal(uses('const STEPS = [{"action":"screenshot","name":"Done"}]'), true);
    assert.equal(uses('const STEPS = [{"action":"click","shot": false}]'), false);
  });

  it('says so when the test or the configuration is missing', () => {
    const e = explain(parseSettings(null, null), side(), 'gone.spec.ts');
    assert.ok(e.warnings.some((w) => /“gone.spec.ts” is not in the tests repository/.test(w)));
    assert.ok(e.warnings.some((w) => /no playwright.config.ts/.test(w)));
  });

  it('draws the whole thing, escaped', () => {
    const html = String(settingsPanel(explain(st, side({ timeout_seconds: 100 }), '<b>x</b>')));
    assert.match(html, /note-warn/);
    assert.match(html, /class="limits"/);
    assert.match(html, /How these limits combine/);
    assert.ok(!html.includes('<b>x</b>'));
  });
});

describe('in the check form and on the check', () => {
  let ctx: TestCtx;
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  const enc = (o: Record<string, string>) => new URLSearchParams(o).toString();
  before(async () => {
    ctx = await makeApp();
    await ctx.app.inject({
      method: 'POST',
      url: '/tests/save',
      headers: { ...ADMIN, ...form },
      payload: enc({
        path: 'quick.spec.ts',
        content: "test.setTimeout(20_000);\ntest('q', async () => { await shot('a'); });\n",
        do: 'save',
      }),
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('answers the live preview for the test and the timeout in the form', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/checks/spec-settings?spec=quick.spec.ts&timeout=20&visual=0&filmstrip=0',
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assertText(r.body, 'The test’s time limit');
    assertText(r.body, 'the test file');
    assertHas(r.body, 'p.note-warn', /not above the test’s \(20 s\)/);
    const roomy = (
      await ctx.app.inject({
        method: 'GET',
        url: '/checks/spec-settings?spec=quick.spec.ts&timeout=120',
        headers: ADMIN,
      })
    ).body;
    assertLacks(roomy, 'p.note-warn', /not above/);
    // nonsense is clamped, not trusted
    const odd = await ctx.app.inject({
      method: 'GET',
      url: '/checks/spec-settings?spec=../../etc/passwd&timeout=-5',
      headers: ADMIN,
    });
    assert.equal(odd.statusCode, 200);
    assertText(odd.body, 'is not in the tests repository');
  });

  it('is in the form, ready to fill in, and on the check page for a browser check', async () => {
    const f = (await ctx.app.inject({ method: 'GET', url: '/checks/new', headers: ADMIN })).body;
    assertHas(f, '#specsettings-live[data-url="/checks/spec-settings"]');
    await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Quick',
        slug: 'quick',
        type: 'browser',
        target: 'https://example.com',
        cfg_spec: 'quick.spec.ts',
        interval_seconds: '300',
        timeout_seconds: '15',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'quick'`)).rows[0].id;
    const page = (await ctx.app.inject({ method: 'GET', url: `/checks/${id}`, headers: ADMIN }))
      .body;
    assertHas(page, 'details#specsettings summary', /Time limits and screenshots/);
    assert.ok(!/which setting wins/i.test(page), 'no precedence-contest wording');
    assertHas(page, 'details#specsettings p.note-warn', /not above the test’s \(20 s\)/);
    // they are settings, so they live in the Settings tab with the rest of the browser settings, not above every tab
    assertHas(page, '[data-panel="settings"] details#specsettings');
    const top = page.slice(0, page.indexOf('class="tabbar"'));
    assert.ok(!top.includes('id="specsettings"'), 'not above the tabs');
    assert.ok(!top.includes('data-uses'), 'what it uses is listed in Settings');
    assertHas(page, '[data-panel="settings"] [data-uses]');
    // a missing test is a problem worth saying at the top; a test that exists is not
    assert.equal(
      top.includes('Not defined yet'),
      page.includes('· not defined yet'),
      'the warning at the top says exactly what Settings marks as missing',
    );
  });
});
