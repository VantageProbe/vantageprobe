// Known answers for the quality calculations (run: node --test quality.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockingTime, checkBudgets, CURVES, logNormalScore, newWeight, addRequest, parseBudgets, perfScore, siteOf } from './quality.ts';

test('a measure scores 0.9 at the good point and 0.5 at the median, as Lighthouse', () => {
  for (const form of ['mobile', 'desktop'] as const)
    for (const c of Object.values(CURVES[form])) {
      assert.ok(Math.abs(logNormalScore(c, c.p10) - 0.9) < 1e-6);
      assert.ok(Math.abs(logNormalScore(c, c.median) - 0.5) < 1e-6);
    }
  assert.equal(logNormalScore(CURVES.mobile.lcpMs, 0), 1);
  // Worked by hand: ln(6000/4000) × 0.9062 / ln(4000/2500) = 0.781; (1 − erf 0.781) / 2 = 0.134.
  const s = logNormalScore(CURVES.mobile.lcpMs, 6000);
  assert.ok(Math.abs(s - 0.1345) < 0.001, String(s));
  assert.ok(logNormalScore(CURVES.desktop.tbtMs, 5000) < 0.01);
});

test('the score weighs the measures present and needs first paint', () => {
  assert.equal(perfScore({ lcpMs: 100 }, 'desktop'), undefined);
  assert.equal(perfScore({ fcpMs: 100, lcpMs: 100, tbtMs: 0, cls: 0 }, 'desktop')?.score, 100);
  // TBT at the desktop median (0.5 × 30) with the rest perfect: (10 + 25 + 15 + 25) / 90.
  assert.equal(perfScore({ fcpMs: 100, lcpMs: 100, tbtMs: 350, cls: 0 }, 'desktop')?.score, 83);
  // Firefox gives no TBT or CLS: first paint and LCP carry it alone.
  const ff = perfScore({ fcpMs: 1600, lcpMs: 2400 }, 'desktop');
  assert.equal(ff?.score, 50);
  assert.deepEqual(ff?.parts.map((p) => p.measure), ['fcpMs', 'lcpMs']);
});

test('blocking time counts what is over 50 ms after first paint', () => {
  assert.equal(blockingTime([{ start: 100, ms: 400 }], 1000), 0); // all before paint
  assert.equal(blockingTime([{ start: 900, ms: 400 }], 1000), 250); // 300 ms after paint, 50 of it allowed
  assert.equal(blockingTime([{ start: 2000, ms: 120 }, { start: 3000, ms: 40 }], 1000), 70);
});

test('weight by type and third party', () => {
  const w = newWeight();
  const hosts = new Set<string>();
  addRequest(w, { resourceType: 'document', bytes: 10_000, host: 'shop.example.co.uk' }, siteOf('shop.example.co.uk'), hosts);
  addRequest(w, { resourceType: 'script', bytes: 300_000, host: 'cdn.example.co.uk' }, 'example.co.uk', hosts);
  addRequest(w, { resourceType: 'script', bytes: 50_000, host: 'www.googletagmanager.com' }, 'example.co.uk', hosts);
  assert.equal(siteOf('shop.example.co.uk'), 'example.co.uk');
  assert.equal(w.bytes, 360_000);
  assert.equal(w.byType.js.bytes, 350_000);
  assert.deepEqual(w.thirdParty, { bytes: 50_000, requests: 1, hosts: 1 });
  const b = checkBudgets({ page_kb: 300, js_kb: 400, requests: 2, perf_score: 90, a11y_issues: 0 }, w, 72, 3);
  assert.deepEqual(b.filter((x) => x.over).map((x) => x.budget), ['page_kb', 'requests', 'perf_score', 'a11y_issues']);
  assert.equal(b[0].text, 'page weight 352 KB (budget 300 KB)');
});

test('budget setting is read defensively', () => {
  assert.deepEqual(parseBudgets('{"page_kb":"2048","js_kb":-1,"bogus":3,"requests":""}'), { page_kb: 2048 });
  assert.deepEqual(parseBudgets('not json'), {});
});
