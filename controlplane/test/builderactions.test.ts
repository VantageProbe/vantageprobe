import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, runPage, type TestCtx } from './helpers';
import { ACTIONS, BuilderError, generateSpec, validateSteps } from '../src/builder';

describe('the no-code editor’s steps for production monitoring', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const bad = (steps: unknown, re: RegExp) =>
    assert.throws(
      () => validateSteps(steps),
      (e) => e instanceof BuilderError && re.test(e.message),
    );

  it('offers checks, waits and the standard actions, in groups', async () => {
    for (const a of [
      'assertHidden',
      'assertEnabled',
      'assertDisabled',
      'assertValue',
      'assertChecked',
      'assertUnchecked',
      'assertSelected',
      'assertPopulated',
      'assertLoaded',
      'waitVisible',
      'waitHidden',
      'waitEnabled',
      'waitUrl',
      'dismissIfPresent',
      'capture',
      'upload',
      'dragTo',
      'screenshot',
    ])
      assert.ok((ACTIONS as readonly string[]).includes(a), a);
    const page = (await ctx.app.inject({ method: 'GET', url: '/tests/builder', headers: ADMIN }))
      .body;
    // the rows are made from a template, whose content a parser keeps apart from the page
    for (const g of ['Do', 'Check', 'Wait for', 'Evidence'])
      assert.match(page, new RegExp(`<optgroup label="${g}">`), g);
    for (const x of [
      '<option value="dismissIfPresent">Dismiss if present</option>',
      '<option value="screenshot">Take screenshot</option>',
      '<option value="assertPopulated">Check table or list has data</option>',
      '<option value="assertLoaded">Check a value has loaded</option>',
      'data-f="optional"',
      'data-f="shot"',
      'data-f="timeout"',
      'data-f="retries"',
      'data-f="via"',
    ])
      assert.ok(page.includes(x), x);
  });

  it('has a check for a table that fills and a value that loads, and a screenshot that waits', () => {
    const out = validateSteps([
      { action: 'assertPopulated', targets: ['css=#panel'], value: '3' },
      { action: 'assertPopulated', targets: ['css=#panel'] },
      { action: 'assertLoaded', targets: ['css=#total'], value: '\\d+' },
      { action: 'assertLoaded', targets: ['css=#total'] },
      { action: 'screenshot', name: 'After save', targets: ['css=#toast'], value: '1500' },
      { action: 'screenshot' },
    ]);
    assert.equal(out[0].value, '3');
    assert.equal(out[1].value, undefined, 'the fewest rows is optional');
    assert.equal(out[2].value, '\\d+');
    assert.equal(out[3].value, undefined, 'a pattern is optional');
    assert.deepEqual(out[4].targets, ['css=#toast'], 'a screenshot can wait for something first');
    assert.equal(out[5].targets, undefined);
    bad([{ action: 'assertPopulated', value: '2' }], /needs something to find/);
    bad([{ action: 'assertPopulated', targets: ['css=#t'], value: 'many' }], /whole number/);
    bad([{ action: 'assertLoaded' }], /needs something to find/);
    bad([{ action: 'screenshot', value: 'soon' }], /number of milliseconds/);
  });

  it('keeps what each kind of step says, and nothing it does not use', () => {
    const out = validateSteps([
      {
        action: 'check',
        name: 'Terms',
        targets: ['css=#terms', 'label=I agree'],
        via: ['text=I agree', ''],
        to: ['css=#ignored'],
        timeout: '4.26',
        retries: '9',
        optional: true,
        shot: 'on',
      },
      { action: 'dragTo', targets: ['text=Card'], to: ['text=Done'], via: ['css=#ignored'] },
      { action: 'dismissIfPresent', targets: ['role=button[name="Accept"]'], timeout: 2 },
      {
        action: 'assertChecked',
        targets: ['css=#terms'],
        optional: false,
        shot: false,
        retries: 0,
      },
      { action: 'capture', targets: ['css=#order'], value: 'ORDER_ID' },
      { action: 'upload', targets: ['css=#file'], value: 'files/a.pdf, files/b.pdf' },
      { action: 'waitUrl', value: '/done', targets: ['css=#ignored'] },
      { action: 'screenshot', name: 'Confirmation' },
    ]);
    assert.deepEqual(out[0], {
      action: 'check',
      name: 'Terms',
      targets: ['css=#terms', 'label=I agree'],
      via: ['text=I agree'],
      timeout: 4.3,
      retries: 3,
      optional: true,
      shot: true,
    });
    assert.deepEqual(
      out[1],
      { action: 'dragTo', targets: ['text=Card'], to: ['text=Done'] },
      'a drop target only belongs to a drag',
    );
    assert.deepEqual(out[2], {
      action: 'dismissIfPresent',
      targets: ['role=button[name="Accept"]'],
      timeout: 2,
    });
    assert.deepEqual(
      out[3],
      { action: 'assertChecked', targets: ['css=#terms'] },
      'defaults are not stored',
    );
    assert.deepEqual(out[6], { action: 'waitUrl', value: '/done' });
  });

  it('refuses a step that cannot work, and says what it needs', () => {
    bad([{ action: 'dragTo', targets: ['text=Card'] }], /needs a place to drop it/);
    bad([{ action: 'assertDisabled' }], /needs something to find/);
    bad([{ action: 'dismissIfPresent' }], /needs something to find/);
    bad([{ action: 'assertValue', targets: ['css=#x'] }], /needs a value/);
    bad([{ action: 'capture', targets: ['css=#x'], value: '9lives' }], /name of a captured value/);
    bad(
      [{ action: 'upload', targets: ['css=#f'], value: '../secret.txt' }],
      /inside the tests folder/,
    );
    bad(
      [{ action: 'upload', targets: ['css=#f'], value: '/etc/passwd' }],
      /inside the tests folder/,
    );
    bad([{ action: 'check', targets: ['css=#a'], via: ['=='] }], /not a valid target/);
  });

  it("keeps a step's group, and times and shows groups and the target each step used on the run", async () => {
    assert.equal(
      validateSteps([{ action: 'goto', value: '/', group: '  Log in  ' }])[0].group,
      'Log in',
    );
    assert.equal(validateSteps([{ action: 'goto', value: '/', group: '   ' }])[0].group, undefined);
    await addCheckVia(ctx, {
      name: 'Groups',
      slug: 'groups',
      type: 'browser',
      target: 'https://x.test',
      cfg_spec: 'a.spec.ts',
    });
    await ctx.db.query('UPDATE agents SET browser = true');
    const uid = await runCheck(ctx, 'groups', {
      data: {
        groups: [
          { group: 'Log in', steps: 3, ms: 1250 },
          { group: 'Checkout', steps: 4, ms: 4100 },
        ],
        selectors: [
          { step: '0010 Open', used: 'role=link[name="Shop"]', index: 0, matches: 1 },
          { step: '0020 Email', used: 'css=#em', index: 1, matches: 1 },
        ],
      },
    });
    const run = (await runPage(ctx.app, uid)).body;
    for (const x of [
      'Step groups',
      'Log in',
      'Checkout',
      'Which target found each step',
      'css=#em',
      'Fallback 2',
      'First choice',
    ])
      assert.ok(run.includes(x), x);
    assert.ok(!run.includes('&quot;groups&quot;'), 'they are not repeated in the raw data');
  });

  it('writes the new fields into the generated test as data, not code', () => {
    const steps = validateSteps([
      {
        action: 'check',
        targets: ['css=#t'],
        via: [`text=Terms \`$\{evil}\``],
        optional: true,
        shot: true,
        timeout: 5,
      },
    ]);
    const spec = generateSpec('Terms', steps);
    const arr = /const STEPS: Step\[\] = ([\s\S]*?);\n\ntest\(/.exec(spec)![1];
    assert.deepEqual(JSON.parse(arr), steps);
  });
  it('has steps for two-step sign-in, APIs, requests, downloads, scripts, scrolling and shared steps', async () => {
    const out = validateSteps([
      { action: 'include', value: 'sign-in' },
      { action: 'totp', targets: ['label=Code'], value: '{{secret.MFA_KEY}}' },
      { action: 'select', targets: ['label=Regions'], value: 'Europe\nAmericas' },
      { action: 'scroll', value: 'bottom' },
      { action: 'scroll', targets: ['css=#footer'] },
      {
        action: 'request',
        value: 'POST /api/orders\nContent-Type: application/json\n\n{"sku":"A1"}',
      },
      { action: 'assertRequest', value: 'api/cart 200' },
      { action: 'assertDownload' },
      { action: 'assertScript', value: 'window.cart.items === 3' },
    ]);
    assert.equal(out[0].targets, undefined);
    assert.equal(out[2].value, 'Europe\nAmericas', 'several options are kept on their lines');
    assert.equal(out[7].value, undefined, 'any file is fine when no name is given');
    bad(
      [{ action: 'totp', targets: ['label=Code'], value: 'GEZDGNBVGY3TQOJQ' }],
      /keep the authenticator key in a secret/,
    );
    bad([{ action: 'totp', value: '{{secret.K}}' }], /needs something to find/);
    assert.equal(
      validateSteps([
        { action: 'messageCode', targets: ['label=Code'], value: 'sms-login /code (\\d+)/' },
      ])[0].value,
      'sms-login /code (\\d+)/',
    );
    bad(
      [{ action: 'messageCode', targets: ['label=Code'], value: 'SMS login' }],
      /name of a message inbox/,
    );
    bad(
      [{ action: 'messageCode', targets: ['label=Code'], value: 'sms /(/' }],
      /not a valid regular expression/,
    );
    bad([{ action: 'messageCode', value: 'sms' }], /needs something to find/);
    bad([{ action: 'scroll', value: 'far' }], /number of pixels/);
    bad([{ action: 'request', value: 'FETCH it now' }], /method and the address/);
    bad([{ action: 'include', value: '../etc' }], /name of the test/);
    bad([{ action: 'assertRequest' }], /needs a value/);
    const page = (await ctx.app.inject({ method: 'GET', url: '/tests/builder', headers: ADMIN }))
      .body;
    for (const x of [
      '<option value="totp">Type a one-time code (2FA)</option>',
      '<option value="messageCode">Type a code from a text or email</option>',
      '<option value="request">Call an API</option>',
      '<option value="include">Run another test (shared steps)</option>',
      '<option value="assertRequest">Check a network request</option>',
      '<option value="assertDownload">Check a file downloaded</option>',
      '<option value="assertScript">Check with JavaScript</option>',
      'textarea data-f="value"',
    ])
      assert.ok(page.includes(x), x);
  });

  it('runs another test only when it is saved, and never itself', async () => {
    const save = (name: string, steps: unknown) =>
      ctx.app.inject({
        method: 'POST',
        url: '/tests/builder',
        headers: { ...ADMIN, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ name, steps: JSON.stringify(steps) }).toString(),
      });
    let r = await save('checkout-flow', [{ action: 'include', value: 'sign-in-shared' }]);
    assert.match(r.body, /there is no test called sign-in-shared/);
    r = await save('sign-in-shared', [{ action: 'goto', value: 'https://example.com/login' }]);
    assert.match(r.body, /Saved as a draft/);
    r = await save('checkout-flow', [
      { action: 'include', value: 'sign-in-shared' },
      { action: 'click', targets: ['css=#buy'] },
    ]);
    assert.match(r.body, /Saved as a draft/);
    r = await save('loop-test', [{ action: 'include', value: 'loop-test' }]);
    assert.match(r.body, /cannot run its own steps/);
  });
});
