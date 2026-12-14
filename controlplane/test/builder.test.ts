import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  enc,
  form,
  makeApp,
  runCheck,
  addCheckVia,
  type TestCtx,
  runPage,
} from './helpers';
import { generateSpec, slugOf, validateSteps, BuilderError } from '../src/builder';
import { getRepo, orgTestsDir } from '../src/testrepo';
import { assertHas, assertText } from './dom';

describe('no-code test editor', () => {
  let ctx: TestCtx;
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const steps = [
    { action: 'goto', value: '{{var.baseUrl}}/login' },
    {
      action: 'fill',
      name: 'Email',
      targets: ['label=Email', 'placeholder=you@x.test'],
      value: 'a@b.test',
    },
    { action: 'click', targets: ['role=button[name="Sign in"]', 'css=#signin'] },
    { action: 'assertUrl', value: '/home' },
  ];
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('validates steps with messages a person can act on', () => {
    assert.throws(() => validateSteps([]), /at least one step/);
    assert.throws(
      () => validateSteps([{ action: 'click' }]),
      /Step 1 \(Click\) needs something to find/,
    );
    assert.throws(() => validateSteps([{ action: 'goto' }]), /needs a value/);
    assert.throws(() => validateSteps([{ action: 'dance' }]), /unknown action/);
    assert.throws(() => validateSteps([{ action: 'waitMs', value: 'soon' }]), /milliseconds/);
    assert.throws(() => validateSteps('nope'), BuilderError);
    const ok = validateSteps([
      { action: 'goto', value: '/', targets: ['css=#ignored'] },
      { action: 'click', name: ' Go ', targets: [' text=Go ', '', 'css=#go'] },
    ]);
    assert.deepEqual(ok, [
      { action: 'goto', value: '/' },
      { action: 'click', name: 'Go', targets: ['text=Go', 'css=#go'] },
    ]);
    assert.equal(slugOf('Login & add to cart!'), 'login-add-to-cart');
  });

  it('generates a spec that cannot be broken out of by step text', () => {
    const evil = [
      { action: 'fill' as const, targets: ['css=#x'], value: '`; process.exit(1); //' },
      { action: 'goto' as const, value: '</script><script>alert(1)</script>' },
    ];
    const spec = generateSpec('Evil "title"\n', evil);
    assert.match(spec, /import \{ runSteps, type Step \} from '.\/vantageprobe-steps'/);
    assert.match(spec, /test\("Evil \\"title\\"\\n"/);
    const arr = /const STEPS: Step\[\] = ([\s\S]*?);\n\ntest\(/.exec(spec)![1];
    assert.deepEqual(JSON.parse(arr), evil, 'the steps are data, not code');
  });

  it('saves a draft: steps file, spec, runtime and an updated fixture, and reloads it for editing', async () => {
    const repo = await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'));
    await repo.write(
      'monitor-fixture.ts',
      '// an older fixture without the reporting field\nexport const test = 1;\n',
    );
    const r = await post('/tests/builder', { name: 'Login flow', steps: JSON.stringify(steps) });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Saved as a draft: login-flow\.spec\.ts/);
    assert.match(r.body, /vantageprobe-steps\.ts and monitor-fixture\.ts/);
    assert.match(r.body, /Generated test/);
    const files = (await repo.files()).map((f) => f.path);
    for (const f of [
      'login-flow.steps.json',
      'login-flow.spec.ts',
      'vantageprobe-steps.ts',
      'monitor-fixture.ts',
    ])
      assert.ok(files.includes(f), f);
    assert.match(await repo.read('monitor-fixture.ts'), /fallbacks/);
    // the current fixture measures page quality with quality.ts beside it, so that comes too
    assert.match(r.body, /monitor-fixture\.ts and quality\.ts/);
    assert.match(await repo.read('quality.ts'), /export function auditPage/);
    // a fixture that needs quality.ts gets it back when it goes missing
    await repo.remove('quality.ts');
    const again = await post('/tests/builder', {
      name: 'Login flow',
      steps: JSON.stringify(steps),
    });
    assert.match(again.body, /also updated quality\.ts/);
    assert.match(await repo.read('quality.ts'), /export function auditPage/);
    assert.deepEqual(JSON.parse(await repo.read('login-flow.steps.json')), steps);
    const edit = (
      await ctx.app.inject({ method: 'GET', url: '/tests/builder?name=login-flow', headers: ADMIN })
    ).body;
    assert.match(edit, /Edit login-flow/);
    assert.match(edit, /placeholder=you@x\.test/);
    assert.match(edit, /\{\{var\.baseUrl\}\}\/login/);
    const dirty = await repo.dirty();
    assert.ok(dirty['login-flow.spec.ts'], 'a draft until deployed');
  });

  it('refuses bad input without writing, and viewers cannot save', async () => {
    const before = (await (await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'))).files()).length;
    assert.match(
      (await post('/tests/builder', { name: '', steps: JSON.stringify(steps) })).body,
      /Give the test a name/,
    );
    const bad = await post('/tests/builder', {
      name: 'Broken',
      steps: JSON.stringify([{ action: 'click' }]),
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /needs something to find/);
    assert.equal(
      (await post('/tests/builder', { name: 'x', steps: JSON.stringify(steps) }, VIEWER))
        .statusCode,
      403,
    );
    assert.equal(
      (await (await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'))).files()).length,
      before,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/tests/builder?name=nope', headers: ADMIN }))
        .statusCode,
      404,
    );
  });

  it('shows the builder on the Tests page', async () => {
    const t = (await ctx.app.inject({ method: 'GET', url: '/tests', headers: ADMIN })).body;
    assert.match(t, /\+ No-code test/);
    assertHas(t, '[href="/tests/builder?name=login-flow"]');
  });

  it('reports fallback locators on the run page and flags the check in the list', async () => {
    await addCheckVia(ctx, {
      name: 'Flow',
      slug: 'flow',
      type: 'browser',
      target: 'https://x.test',
      cfg_spec: 'login-flow.spec.ts',
    });
    await ctx.db.query('UPDATE agents SET browser = true');
    const uid = await runCheck(ctx, 'flow', {
      data: {
        locator_fallbacks: [
          { step: '0020 Email', primary: 'label=Email', used: 'placeholder=you@x.test', index: 1 },
        ],
      },
    });
    const run = (await runPage(ctx.app, uid)).body;
    assert.match(run, /passed some steps through a fallback locator/);
    assertText(run, 'label=Email → placeholder=you@x.test');
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN })).body,
      /fallback locator/,
    );
    await runCheck(ctx, 'flow', {});
    assert.ok(
      !/fallback locator/.test(
        (await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN })).body,
      ),
      'clears once the next run needs none',
    );
  });
});
