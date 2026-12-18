import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffRequests } from '../src/runcompare';

const r = (url: string, status: number | null, method = 'GET') => ({ method, url, status });

test('names the requests that fail now and worked before', () => {
  const good = [
    r('https://x.test/app.js?v=1', 200),
    r('https://x.test/api/cart', 200),
    r('https://x.test/old', 404),
  ];
  const bad = [
    r('https://x.test/app.js?v=2', 200),
    r('https://x.test/api/cart?t=9', 503),
    r('https://x.test/old', 404), // failed before too
    r('https://x.test/new', 500), // not made in the good run
  ];
  assert.deepEqual(diffRequests(bad, good), [
    'GET https://x.test/api/cart answered 503 (last good run: 200)',
    'GET https://x.test/new answered 500 (last good run: not made)',
  ]);
});

test('says nothing when nothing new failed, and counts the overflow', () => {
  const same = [r('https://x.test/a', 200), r('https://x.test/b', 500)];
  assert.deepEqual(diffRequests(same, [...same]), []);
  const many = Array.from({ length: 6 }, (_, i) => r(`https://x.test/${i}`, 500));
  const out = diffRequests(many, [], 3);
  assert.equal(out.length, 4);
  assert.match(out[3], /and 3 more/);
  assert.match(
    diffRequests([r('https://x.test/z', 0)], [r('https://x.test/z', 200)])[0],
    /no response/,
  );
});
