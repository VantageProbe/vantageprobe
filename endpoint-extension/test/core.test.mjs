// The measuring, on its own (no browser): node --test endpoint-extension/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const core = createRequire(import.meta.url)('../core.js');
const { normalizeDomain, matchesApp, originPatterns, percentile, Aggregator, keepUnsent, hostOf } = core;

test('a domain is written the way the agent and the control plane write it', () => {
  for (const [input, want] of [
    ['pay.example.com', 'pay.example.com'],
    ['  PAY.Example.COM  ', 'pay.example.com'],
    ['https://user:secret@pay.example.com:8443/login?x=1#t', 'pay.example.com'],
    ['pay.example.com.', 'pay.example.com'],
    ['*.example.com', '*.example.com'],
    ['10.20.30.40', '10.20.30.40'],
    ['intranet', 'intranet'],
    ['', ''], ['*', ''], ['*.com', ''], ['a b.com', ''], ['under_score.com', ''], ['300.1.1.1', ''], ['*.10.0.0.1', ''], ['42', ''], [null, ''],
  ]) assert.equal(normalizeDomain(input), want, String(input));
});

test('a name matches itself, or the names under a wildcard, and nothing that only looks like them', () => {
  assert.ok(matchesApp('pay.example.com', 'pay.example.com'));
  assert.ok(!matchesApp('x.pay.example.com', 'pay.example.com'));
  assert.ok(matchesApp('example.com', '*.example.com') && matchesApp('a.b.example.com', '*.example.com'));
  assert.ok(!matchesApp('badexample.com', '*.example.com'));
  assert.ok(!matchesApp('example.com.evil.net', '*.example.com'));
});

test('the permission asked for is the domain and nothing broader', () => {
  assert.deepEqual(originPatterns('pay.example.com'), ['*://pay.example.com/*']);
  assert.deepEqual(originPatterns('*.example.com'), ['*://*.example.com/*', '*://example.com/*']);
  assert.deepEqual(originPatterns('https://Pay.example.com/x'), ['*://pay.example.com/*']);
  for (const bad of ['', '*', '*.com', 'a b']) assert.deepEqual(originPatterns(bad), [], bad);
  for (const d of ['pay.example.com', '*.example.com'])
    for (const p of originPatterns(d)) assert.ok(!/^\*:\/\/\*\/|<all_urls>/.test(p), p);
});

test('percentiles lie between the numbers they come from', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25);
  assert.ok(Math.abs(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 100], 0.95) - 59.05) < 1e-9, 'between 9 and 100, 55% of the way');
  assert.equal(hostOf('https://Pay.Example.com:8443/x'), 'pay.example.com');
  assert.equal(hostOf('not a url'), '');
});

const T0 = Date.UTC(2026, 10, 28, 12, 0, 5);
const mk = (...domains) => new Aggregator((h) => domains.some((d) => matchesApp(h, d)));
const req = (a, id, url, { start, first, end, status = 200, type = 'xmlhttprequest', failed = false, bytes = 0 }) => {
  a.begin(id, start);
  if (first !== undefined) a.firstByte(id, first);
  return a.finish({ id, url, type, status, ts: end, failed, bytes });
};

test('a minute of requests is summed: how many, how many failed, how long to the first byte and to the whole answer', () => {
  const a = mk('pay.example.com');
  req(a, '1', 'https://pay.example.com/api/a', { start: T0, first: T0 + 100, end: T0 + 300, bytes: 1000 });
  req(a, '2', 'https://pay.example.com/api/b', { start: T0 + 1000, first: T0 + 1300, end: T0 + 1900, bytes: 500 });
  req(a, '3', 'https://pay.example.com/api/c', { start: T0 + 2000, first: T0 + 2100, end: T0 + 2150, status: 503 });
  req(a, '4', 'https://pay.example.com/', { start: T0 + 3000, first: T0 + 3200, end: T0 + 3900, type: 'main_frame' });
  req(a, '5', 'https://pay.example.com/api/d', { start: T0 + 4000, end: T0 + 4500, failed: true, status: 0 });
  const [m, ...rest] = a.flush(T0 + 120_000);
  assert.equal(rest.length, 0);
  assert.equal(m.domain, 'pay.example.com');
  assert.equal(m.ts, Math.floor(T0 / 60000) * 60000);
  assert.deepEqual([m.requests, m.errors, m.pages], [5, 2, 1], 'a 503 and a request with no answer are failures');
  // first byte: 100, 300, 100, 200 (the failed request has none)
  assert.equal(m.ttfb_p50, 150);
  assert.equal(m.total_p50, 600, 'whole answer: 150, 300, 900, 900 (the failed one has none): the middle two are 300 and 900');
  assert.equal(m.bytes, 1500);
});

test('a domain that was not chosen leaves nothing behind, even for a request that was timed', () => {
  const a = mk('pay.example.com');
  assert.equal(req(a, '1', 'https://social.example.org/feed', { start: T0, first: T0 + 10, end: T0 + 50 }), false);
  assert.equal(req(a, '2', 'https://pay.example.com.evil.io/', { start: T0, first: T0 + 10, end: T0 + 50 }), false);
  assert.deepEqual(a.flush(T0 + 120_000, true), []);
  assert.deepEqual(a.snapshot(), {});
});

test('a minute that is not over yet stays, and a minute is reported once', () => {
  const a = mk('*.example.com');
  req(a, '1', 'https://a.example.com/', { start: T0, first: T0 + 5, end: T0 + 20 });
  assert.deepEqual(a.flush(T0 + 10_000), [], 'the current minute is not over');
  assert.equal(a.flush(T0 + 61_000).length, 1);
  assert.deepEqual(a.flush(T0 + 61_000), [], 'and it is not reported again');
});

test('each host and each minute is its own row, in time order', () => {
  const a = mk('*.example.com');
  req(a, '1', 'https://b.example.com/', { start: T0 + 70_000, end: T0 + 70_100 });
  req(a, '2', 'https://a.example.com/', { start: T0, end: T0 + 100 });
  req(a, '3', 'https://b.example.com/', { start: T0, end: T0 + 100 });
  const rows = a.flush(T0 + 300_000);
  assert.deepEqual(rows.map((r) => `${r.domain}@${(r.ts - Math.floor(T0 / 60000) * 60000) / 1000}`), ['a.example.com@0', 'b.example.com@0', 'b.example.com@60']);
});

test('a request that is aborted or never began is not counted, and one left open for ten minutes is given up on', () => {
  const a = mk('pay.example.com');
  a.begin('x', T0);
  a.forget('x');
  assert.equal(a.finish({ id: 'x', url: 'https://pay.example.com/', ts: T0 + 5 }), false);
  assert.equal(a.finish({ id: 'never-began', url: 'https://pay.example.com/', ts: T0 + 5 }), false);
  a.begin('stuck', T0);
  a.flush(T0 + 11 * 60_000);
  assert.equal(a.finish({ id: 'stuck', url: 'https://pay.example.com/', ts: T0 + 11 * 60_000 }), false);
});

test('a busy minute keeps a bounded number of samples', () => {
  const a = mk('pay.example.com');
  for (let i = 0; i < 2000; i++) req(a, String(i), 'https://pay.example.com/x', { start: T0, first: T0 + 10, end: T0 + 20 });
  assert.equal(a.flush(T0 + 120_000)[0].requests, 2000, 'every request is counted');
  const b = mk('pay.example.com');
  for (let i = 0; i < 2000; i++) req(b, String(i), 'https://pay.example.com/x', { start: T0, first: T0 + 10, end: T0 + 20 });
  assert.ok(Object.values(b.snapshot())[0].ttfb.length <= 500);
});

test('what could not be delivered is tried again, newest kept', () => {
  assert.deepEqual(keepUnsent([1, 2], [3], 10), [1, 2, 3]);
  assert.deepEqual(keepUnsent([1, 2, 3], [4, 5], 3), [3, 4, 5]);
});

test('the sums survive the browser stopping the extension in between', () => {
  const a = mk('pay.example.com');
  req(a, '1', 'https://pay.example.com/', { start: T0, first: T0 + 50, end: T0 + 80 });
  const saved = JSON.parse(JSON.stringify(a.snapshot()));
  const b = mk('pay.example.com');
  b.restore(saved);
  req(b, '2', 'https://pay.example.com/', { start: T0 + 1000, first: T0 + 1050, end: T0 + 1090 });
  assert.equal(b.flush(T0 + 120_000)[0].requests, 2);
});

// chrome.permissions.request() refuses any pattern the manifest's optional_host_permissions does not cover ("Only permissions specified in the
// manifest may be requested"). A scheme of * is only covered by a * scheme, so http://*/* plus https://*/* was not enough.
test('every permission the popup asks for is declared as optional in the manifest', async () => {
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const covers = (decl, p) => {
    const [ds, dh] = [decl.split('://')[0], decl.split('://')[1].split('/')[0]];
    const [ps, ph] = [p.split('://')[0], p.split('://')[1].split('/')[0]];
    const schemeOk = ds === '*' || ds === ps;
    const hostOk = dh === '*' || dh === ph || (dh.startsWith('*.') && ph.endsWith(dh.slice(1)));
    return schemeOk && hostOk;
  };
  for (const d of ['pay.example.com', '*.example.com'])
    for (const p of originPatterns(d))
      assert.ok(manifest.optional_host_permissions.some((decl) => covers(decl, p)), `${p} is not covered by the manifest`);
});

test('a call the agent refuses for lack of an Origin is repeated once with the extension header', async () => {
  const seen = [];
  const run = async (answers) => {
    seen.length = 0;
    globalThis.fetch = async (u, o) => { seen.push(o?.headers?.['X-VantageProbe-Extension']); const a = answers.shift(); if (a instanceof Error) throw a; return { status: a }; };
    return core.bridgeFetch('http://127.0.0.1:1/v1/status', { headers: { 'Content-Type': 'application/json' } });
  };
  assert.equal((await run([200])).status, 200);
  assert.deepEqual(seen, [undefined], 'the header is not sent unless it is needed');
  assert.equal((await run([403, 200])).status, 200);
  assert.deepEqual(seen, [undefined, '1']);
  assert.equal((await run([500])).status, 500, 'only a 403 is retried');
  assert.equal(seen.length, 1);
  assert.equal((await run([new TypeError('failed'), 200])).status, 200, 'a refused preflight is retried too');
  await assert.rejects(run([new TypeError('down'), new TypeError('down')]), 'an agent that is not running still fails');
});
