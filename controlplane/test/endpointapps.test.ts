import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanMinutes,
  matchesApp,
  normalizeDomain,
  MAX_MINUTES_PER_CHECKIN,
} from '../src/endpointapps';

const NOW = Date.UTC(2026, 10, 28, 12, 0, 30);
const minute = (o: Record<string, unknown> = {}) => ({
  domain: 'pay.example.com',
  ts: NOW - 60_000,
  requests: 20,
  errors: 1,
  pages: 2,
  ttfb_p50: 180,
  ttfb_p95: 900,
  total_p50: 320,
  total_p95: 1400,
  bytes: 120_000,
  ...o,
});

describe('writing a domain', () => {
  it('keeps the host and nothing else of what was pasted', () => {
    for (const [input, want] of [
      ['pay.example.com', 'pay.example.com'],
      ['  PAY.Example.COM  ', 'pay.example.com'],
      ['https://pay.example.com/login?next=/x#top', 'pay.example.com'],
      ['https://user:secret@pay.example.com:8443/', 'pay.example.com'],
      ['pay.example.com.', 'pay.example.com'],
      ['*.example.com', '*.example.com'],
      ['10.20.30.40', '10.20.30.40'],
      ['intranet', 'intranet'],
    ] as const)
      assert.equal(normalizeDomain(input), want, input);
  });

  it('refuses what is not a domain, and a wildcard that would be everything', () => {
    for (const bad of [
      '',
      '   ',
      '*',
      '*.com',
      '*.',
      'a b.com',
      'under_score.com',
      '-x.com',
      'x-.com',
      '300.1.1.1',
      '*.10.0.0.1',
      '<script>',
      'a'.repeat(64) + '.com',
      'a.'.repeat(130) + 'com',
      null,
      undefined,
      42,
    ])
      assert.equal(normalizeDomain(bad), null, String(bad));
  });

  it('matches the name itself, or the names under a wildcard, and nothing that only looks like them', () => {
    assert.ok(matchesApp('pay.example.com', 'pay.example.com'));
    assert.ok(!matchesApp('x.pay.example.com', 'pay.example.com'));
    assert.ok(matchesApp('pay.example.com', '*.example.com'));
    assert.ok(matchesApp('example.com', '*.example.com'));
    assert.ok(matchesApp('a.b.example.com', '*.example.com'));
    assert.ok(!matchesApp('badexample.com', '*.example.com'), 'a suffix is not a subdomain');
    assert.ok(!matchesApp('example.com.evil.net', '*.example.com'));
  });
});

describe('what a device reports', () => {
  const chosen = ['pay.example.com', '*.corp.example.net'];

  it('is kept when the domain was chosen, and only then', () => {
    const out = cleanMinutes(
      [
        minute(),
        minute({ domain: 'social.example.org' }),
        minute({ domain: 'api.corp.example.net' }),
        minute({ domain: 'corp.example.net.evil.io' }),
      ],
      chosen,
      NOW,
    );
    assert.deepEqual(out.map((m) => m.domain).sort(), ['api.corp.example.net', 'pay.example.com']);
  });

  it('keeps nothing when no domain is chosen', () => {
    assert.deepEqual(cleanMinutes([minute()], [], NOW), []);
    assert.deepEqual(cleanMinutes('nope', chosen, NOW), []);
    assert.deepEqual(cleanMinutes(null, chosen, NOW), []);
  });

  it('puts a minute on its minute, and drops one that is old, in the future or not a time', () => {
    const [m] = cleanMinutes([minute({ ts: NOW - 90_000 })], chosen, NOW);
    assert.equal(m.ts.getTime() % 60_000, 0);
    for (const ts of [NOW - 4 * 3600_000, NOW + 3600_000, 'yesterday', null, NaN])
      assert.equal(cleanMinutes([minute({ ts })], chosen, NOW).length, 0, String(ts));
    assert.equal(
      cleanMinutes([minute({ ts: new Date(NOW - 120_000).toISOString() })], chosen, NOW).length,
      1,
    );
  });

  it('bounds the numbers, and an error count cannot exceed the requests', () => {
    const [m] = cleanMinutes(
      [
        minute({
          requests: 5,
          errors: 50,
          pages: 99,
          ttfb_p50: -3,
          ttfb_p95: 1e12,
          total_p50: 'x',
          bytes: 'lots',
        }),
      ],
      chosen,
      NOW,
    );
    assert.deepEqual([m.requests, m.errors, m.pages], [5, 5, 5]);
    assert.deepEqual([m.ttfb_p50, m.ttfb_p95, m.total_p50, m.bytes], [null, null, null, null]);
    assert.equal(
      cleanMinutes([minute({ requests: 0 })], chosen, NOW).length,
      0,
      'a minute with no request says nothing',
    );
    assert.equal(cleanMinutes([minute({ requests: 'many' })], chosen, NOW).length, 0);
  });

  it('is limited in how much one check-in can carry, and in how many different hosts a wildcard can bring in', () => {
    const many = Array.from({ length: MAX_MINUTES_PER_CHECKIN + 50 }, () => minute());
    assert.equal(cleanMinutes(many, chosen, NOW).length, MAX_MINUTES_PER_CHECKIN);
    const hosts = Array.from({ length: 200 }, (_, i) =>
      minute({ domain: `h${i}.corp.example.net` }),
    );
    assert.equal(new Set(cleanMinutes(hosts, chosen, NOW).map((m) => m.domain)).size, 60);
    assert.deepEqual(
      cleanMinutes([null, 7, 'x', [], minute()], chosen, NOW).length,
      1,
      'junk entries are skipped',
    );
  });
});
