import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { apiHeadline, apiSteps } from '../src/pages.apisteps';
import { METRIC_RULES } from '../src/alertrules';
import { assertHas, assertLacks, assertText, select } from './dom';

const steps = [
  {
    name: 'sign in',
    method: 'POST',
    url: 'https://api.example.com/login',
    ok: true,
    status_code: 200,
    ms: 120,
    assertions: [{ ok: true, text: 'status = 200' }],
    captured: ['token'],
    phases: { dns_ms: 3, connect_ms: 8, tls_ms: 20, wait_ms: 80, download_ms: 2 },
    request: {
      headers: { authorization: '[redacted]', accept: 'application/json' },
      body: '{"user":"a"}',
      content_type: 'application/json',
    },
    response: {
      headers: { 'content-type': 'application/json' },
      body: '{"token":"x"}',
      content_type: 'application/json',
      body_bytes: 13,
    },
  },
  {
    name: 'orders',
    method: 'GET',
    url: 'https://api.example.com/orders',
    ok: false,
    status_code: 500,
    ms: 300,
    error: 'status = 200 failed',
    assertions: [{ ok: false, text: 'status = 200', got: '500' }],
  },
  { name: 'cleanup', method: 'DELETE', url: 'https://api.example.com/x', skipped: true },
];
const data = {
  api_steps: steps,
  steps_total: 3,
  steps_passed: 1,
  completion_pct: 33.3,
  transaction_ms: 420,
};

describe('what an API check reports', () => {
  it('reads completion and transaction time, and works them out for runs from before they existed', () => {
    const h = apiHeadline(data)!;
    assert.deepEqual([h.total, h.passed, h.completion, h.transactionMs], [3, 1, 33.3, 420]);
    const old = apiHeadline({ api_steps: steps.map(({ ok, ms }) => ({ ok, ms })) })!;
    assert.equal(old.passed, 1);
    assert.ok(Math.abs(old.completion! - 33.33) < 0.1);
    assert.equal(old.transactionMs, 420);
    assert.equal(apiHeadline({ status: 'x' }), null);
    assert.equal(apiHeadline(null), null);
  });

  it('shows every step with its request, response, checks and time, and hides credentials', () => {
    const html = String(apiSteps(data));
    assertText(html, 'sign in');
    assertText(html, 'status = 200');
    assertText(html, 'not run: an earlier step failed');
    assertText(html, 'hidden: it carries a credential');
    assertHas(html, 'a[href*="docs/checks.md"]');
    assert.equal((html.match(/class="apistep /g) ?? []).length, 3);
    assert.ok(!html.includes('[redacted]'), 'the marker is explained, not shown as a value');
    // a failed step opens by itself, a passed one does not
    assert.match(html, /<details class="apistep bad"[^>]*\sopen/);
    const okTag = /<details class="apistep ok"([^>]*)>/.exec(html);
    assert.ok(okTag && !/\sopen\b/.test(okTag[1]), 'a step that passed starts closed');
    assertText(html, '"token": "x"');
  });

  it('draws nothing for a run that is not an API run, and escapes what steps contain', () => {
    assert.equal(String(apiSteps({ status: 'x' })), '');
    const evil = String(
      apiSteps({
        api_steps: [{ name: '<script>x</script>', method: 'GET', url: 'u', ok: true, ms: 1 }],
      }),
    );
    assertLacks(evil, 'script');
  });

  it('has alert rules for the share of steps passing and for the whole flow’s time', () => {
    assert.equal(METRIC_RULES.api_completion_below.read({ completion_pct: 60 }), 60);
    assert.ok('below' in METRIC_RULES.api_completion_below);
    assert.equal(METRIC_RULES.api_time_over_ms.read({ transaction_ms: 900 }), 900);
    assert.equal(METRIC_RULES.api_time_over_ms.read({}), null);
  });
});

describe('where a step’s time went, on its card', () => {
  const page = String(apiSteps(data));

  it('draws a bar of the phases in the title row, in the order they happen and the colours of an HTTP request', () => {
    const bar = select(page, '#apistep-1 summary .phasebar.mini i');
    assert.deepEqual(
      bar.map((b) => b.attrs.class.replace('ph ph-', '')),
      ['dns', 'connect', 'tls', 'wait', 'download'],
    );
    assert.match(bar[3].attrs.title, /Wait: 80 ms/);
  });

  it('leaves out a step that measured nothing', () => {
    assertLacks(page, '#apistep-2 .phasebar');
    assertLacks(page, '#apistep-3 .phasebar');
  });

  it('gives each phase label inside the card the colour it has in the bar, and leaves out phases of no time', () => {
    const none = String(
      apiSteps({
        ...data,
        api_steps: [
          {
            ...steps[0],
            phases: { dns_ms: 0, connect_ms: 0, tls_ms: 0, wait_ms: 40, download_ms: 1 },
          },
        ],
      }),
    );
    assert.equal(select(none, '#apistep-1 .apiphases .chip i.ph').length, 2);
    assertHas(none, '#apistep-1 .apiphases .chip i.ph-wait');
    assertLacks(none, '#apistep-1 .apiphases i.ph-dns');
  });
});
