import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, runCheck, runPage, type TestCtx } from './helpers';
import { assertHas } from './dom';
import { qualityBody, scoreBand, type Quality } from '../src/qualityview';
import { buildConfig } from '../src/checkform';
import { plainFailure } from '../src/explain';

const sample = (over: Partial<Quality> = {}): Quality => ({
  form: 'desktop',
  score: 62,
  a11y: {
    issues: [
      {
        rule: 'image-alt',
        impact: 'critical',
        help: 'An image has no text alternative (alt).',
        count: 3,
        samples: ['<img src="/hero.png"><script>alert(1)</script>'],
        pages: 2,
      },
      {
        rule: 'heading-order',
        impact: 'moderate',
        help: 'A heading level is skipped.',
        count: 1,
        samples: ['<h4> Specs'],
      },
    ],
    total: 4,
    serious: 3,
  },
  weight: {
    bytes: 2_400_000,
    requests: 61,
    byType: {
      js: { bytes: 900_000, requests: 14 },
      image: { bytes: 1_300_000, requests: 30 },
      html: { bytes: 40_000, requests: 2 },
    },
    thirdParty: { bytes: 320_000, requests: 9, hosts: 4 },
  },
  budgets: [
    {
      budget: 'page_kb',
      what: 'page weight',
      value: 2344,
      limit: 2048,
      over: true,
      text: 'page weight 2.3 MB (budget 2 MB)',
    },
    {
      budget: 'perf_score',
      what: 'performance score',
      value: 62,
      limit: 50,
      over: false,
      text: 'performance score 62 (budget at least 50)',
    },
  ],
  over: ['page weight 2.3 MB (budget 2 MB)'],
  pages: [
    {
      url: 'https://shop.example.com/',
      title: 'Shop',
      score: 62,
      parts: [
        { measure: 'fcpMs', value: 900, score: 0.97, weight: 10 },
        { measure: 'lcpMs', value: 2600, score: 0.41, weight: 25 },
        { measure: 'tbtMs', value: 300, score: 0.6, weight: 30 },
        { measure: 'cls', value: 0.02, score: 1, weight: 25 },
      ],
    },
    {
      url: 'https://shop.example.com/cart',
      title: 'Cart',
      score: 88,
      parts: [{ measure: 'fcpMs', value: 700, score: 0.99, weight: 10 }],
    },
  ],
  ...over,
});

describe('page quality: the section of a browser run', () => {
  it('shows the score with its band, problems, weight and budgets, and escapes what pages put in it', () => {
    const out = String(qualityBody(sample()));
    assertHas(out, '.qring.warn text', '62');
    assertHas(out, '.qtile .badge.warn', 'Needs work');
    assert.match(out, /Lowest of 2 pages, scored against desktop thresholds/);
    assertHas(out, '.qbig.bad', '3');
    assert.match(out, /serious or critical, 1 minor or moderate on 2 pages/);
    assertHas(out, '.qbig', '2.3 MB');
    assert.match(out, /61 requests, 878\.9 KB of JavaScript/);
    assertHas(out, '.qtbl .badge.bad', 'Over');
    assertHas(out, '.qtbl .badge.ok', 'Within');
    assert.match(out, /at least 50/);
    assertHas(out, '.qtbl .badge.bad', 'critical');
    assert.match(out, /image-alt · on 2 pages/);
    assert.ok(!out.includes('<script>alert(1)'), 'a sample is text, never markup');
    assert.match(out, /&lt;script&gt;alert\(1\)/);
    assert.match(out, /From other sites/);
    assert.match(out, /4 hosts/);
    assert.match(out, /Not reported by this browser/, 'a page without blocking time says so');
  });

  it('bands follow Lighthouse', () => {
    assert.deepEqual(
      [100, 90, 89, 50, 49, 0].map((s) => scoreBand(s).word),
      ['Good', 'Good', 'Needs work', 'Needs work', 'Poor', 'Poor'],
    );
  });

  it('says what is missing rather than inventing it', () => {
    const out = String(
      qualityBody({
        a11y: { issues: [], total: 0, serious: 0 },
        pages: [{ url: 'https://x.test/' }],
      }),
    );
    assert.match(out, /did not report first paint, so there is no score/);
    assert.match(out, /nothing serious found/);
    assert.match(out, /No problems found by these rules/);
    assert.ok(!out.includes('Budgets'));
  });
});

describe('page quality: settings, explanation', () => {
  it('reads budgets from the form and from the API, and refuses nonsense', () => {
    const cfg = buildConfig('browser', {
      cfg_spec: 'shop.spec.ts',
      cfg_budget_page_kb: '2048',
      cfg_budget_perf_score: '90',
      cfg_budget_a11y_issues: '0',
      cfg_budget_js_kb: '',
      cfg_budget_enforce: 'fail',
    });
    assert.deepEqual(cfg.budgets, { page_kb: 2048, perf_score: 90, a11y_issues: 0 });
    assert.equal(cfg.budget_enforce, 'fail');
    assert.equal(cfg.quality, undefined, 'measured unless turned off');
    const api = buildConfig('browser', {
      cfg_spec: 's.spec.ts',
      cfg_budgets: '{"js_kb":300}',
      cfg_quality: 'false',
    });
    assert.deepEqual(api.budgets, { js_kb: 300 });
    assert.equal(api.budget_enforce, undefined, 'budgets warn by default');
    assert.equal(api.quality, false);
    assert.throws(
      () => buildConfig('browser', { cfg_spec: 's.spec.ts', cfg_budget_perf_score: '120' }),
      /Performance score budget must be a number from 0 to 100/,
    );
    assert.throws(
      () => buildConfig('browser', { cfg_spec: 's.spec.ts', cfg_budgets: '{"weight":1}' }),
      /Unknown budget "weight"/,
    );
    assert.throws(
      () => buildConfig('browser', { cfg_spec: 's.spec.ts', cfg_budgets: '{"js_kb":"lots"}' }),
      /JavaScript budget/,
    );
  });

  it('explains a run that failed only on its budgets', () => {
    const one = plainFailure('browser', 'Over budget: page weight 2.3 MB (budget 2 MB)', {});
    assert.equal(
      one.headline,
      'The test passed, but the pages went over a budget: page weight 2.3 MB (budget 2 MB).',
    );
    const two = plainFailure(
      'browser',
      'Pixel 7: Over budget: JavaScript 900 KB (budget 500 KB); performance score 41 (budget at least 50)',
      {},
    );
    assert.equal(two.headline, 'The test passed, but the pages went over 2 budgets.');
    assert.match(two.meaning[0], /JavaScript 900 KB \(budget 500 KB\); performance score 41/);
  });
});

describe('page quality: on the run, and in alerts', () => {
  let ctx: TestCtx;
  let checkId: string;
  const hits: { state: string; message: string }[] = [];
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' }, async (_u, init) => {
      const b = JSON.parse(init.body);
      hits.push({ state: b.state, message: b.message });
      return { ok: true, status: 200 };
    });
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash, browser, org_id) VALUES ('b', 'x', 'h', true, (SELECT id FROM orgs LIMIT 1)) ON CONFLICT DO NOTHING`,
    );
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      type: 'browser',
      target: 'https://shop.example.com',
      interval_seconds: '60',
      cfg_spec: 'shop.spec.ts',
      cfg_budget_page_kb: '2048',
    });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    await ctx.db.query(`UPDATE agents SET browser = true`);
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps the budgets on the check and shows them on its form', async () => {
    const c = (await ctx.db.query('SELECT config FROM checks WHERE id = $1', [checkId])).rows[0]
      .config;
    assert.deepEqual(c.budgets, { page_kb: 2048 });
    const edit = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}/edit`, headers: ADMIN })
    ).body;
    assertHas(edit, 'details#keep[open] summary .mut', /1 budget, warn/);
    assertHas(edit, 'input[name="cfg_budget_page_kb"][value="2048"]');
  });

  it('shows the section on the run, warns when a passing run is over budget, and keeps it out of the raw data', async () => {
    const uid = await runCheck(ctx, 'shop', { data: { quality: sample() } });
    const page = (await runPage(ctx.app, uid)).body;
    assertHas(page, 'details[data-sec="quality"] summary', 'Page quality');
    assertHas(page, '.note.qover', 'Over budget.');
    assert.match(page, /page weight 2\.3 MB \(budget 2 MB\)\. The run still passed/);
    assert.ok(!/&quot;quality&quot;/.test(page), 'not repeated in "Everything the check recorded"');
  });

  it('alerts on a low score and on accessibility problems, and resolves', async () => {
    const ch = (
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook', 'webhook', 'https://h.test/x', (SELECT org_id FROM checks WHERE id = $1)) RETURNING id`,
        [checkId],
      )
    ).rows[0].id;
    const post = (payload: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url: '/alerts/rules',
        headers: { ...ADMIN, ...form },
        payload: enc(payload),
      });
    for (const [name, kind, threshold] of [
      ['Slow pages', 'perf_score_below', '70'],
      ['Accessibility', 'a11y_issues_over', '0'],
      ['Heavy', 'page_weight_over_kb', '2048'],
      ['Script', 'js_weight_over_kb', '1000'],
    ])
      assert.equal(
        (await post({ name, check_id: checkId, kind, threshold, consecutive: '1', channel_id: ch }))
          .statusCode,
        302,
        kind,
      );
    hits.length = 0;
    await runCheck(ctx, 'shop', { data: { quality: sample() } });
    const msgs = hits.map((h) => h.message).join('\n');
    assert.match(msgs, /Slow pages.*performance score below 70/);
    assert.match(msgs, /Accessibility.*serious accessibility problems over 0/);
    assert.match(msgs, /Heavy.*page weight over 2048 KB/);
    assert.ok(!/Script/.test(msgs), '879 KB of JavaScript is under 1000');
    hits.length = 0;
    await runCheck(ctx, 'shop', {
      data: {
        quality: sample({
          score: 95,
          a11y: { issues: [], total: 0, serious: 0 },
          weight: { bytes: 500_000, requests: 10 },
        }),
      },
    });
    assert.equal(hits.filter((h) => h.state === 'ok').length, 3, JSON.stringify(hits));
    const rules = (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body;
    assert.match(rules, /a performance score below 70/);
    assert.match(rules, /more than 0 serious accessibility problems/);
  });

  it('a run without quality data has no section and fires nothing', async () => {
    hits.length = 0;
    const uid = await runCheck(ctx, 'shop', {});
    const page = (await runPage(ctx.app, uid)).body;
    assert.ok(!page.includes('data-sec="quality"'));
    assert.equal(hits.filter((h) => h.state === 'firing').length, 0);
  });
});
