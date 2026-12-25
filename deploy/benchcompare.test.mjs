import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, key, table } from './benchcompare.mjs';

const run = (...pairs) => pairs.map(([label, mean]) => ({ label, mean }));

test('a query that is twice as slow and slower by a real amount fails', () => {
  const { slower } = compare(run(['overview', 40]), run(['overview', 120]));
  assert.deepEqual(
    slower.map((r) => r.label),
    ['overview'],
  );
});

test('a big proportion of almost nothing is noise, not a regression', () => {
  assert.deepEqual(compare(run(['lease', 0.4]), run(['lease', 1.1])).slower, []);
});

test('a few milliseconds more on a slow query is within the noise of a shared machine', () => {
  assert.deepEqual(compare(run(['sum', 200]), run(['sum', 250])).slower, []);
});

test('faster is never a failure, and says by how much', () => {
  const { rows, slower } = compare(run(['tick', 100]), run(['tick', 20]));
  assert.deepEqual(slower, []);
  assert.equal(rows[0].change, 0.2);
});

test('a query with no earlier measurement is shown but cannot fail', () => {
  const { rows, slower } = compare(run(['old', 10]), run(['new', 900]));
  assert.deepEqual(slower, []);
  assert.deepEqual([rows[0].before, rows[0].change], [null, null]);
});

test('compares a query under its name, not under the size of the run that was in its label', () => {
  assert.equal(
    key('first walk of the assignments (creates the jobs)'),
    'first walk of the assignments (creates the jobs)',
  );
  assert.equal(key('pairs 11,000 rows'), 'pairs');
  const { slower } = compare(run(['scan 300 rows', 40]), run(['scan 1,800 rows', 130]));
  assert.equal(slower.length, 1);
});

test('the limits can be tightened', () => {
  assert.equal(
    compare(run(['q', 100]), run(['q', 140]), { ratio: 1.2, floorMs: 10 }).slower.length,
    1,
  );
});

test('prints a line for every query and marks the slower ones', () => {
  const { rows } = compare(run(['a', 10], ['b', 50]), run(['a', 11], ['b', 200]));
  const text = table(rows);
  assert.match(text, /^a\b.*\(1\.10×\)$/m);
  assert.match(text, /^b\b.*\(4\.00×\)\s+SLOWER$/m);
});

// what a slow CI machine gave: everything about 1.6 times as slow, and one query just past twice
const usual = run(['a', 25], ['b', 35], ['c', 140], ['d', 495], ['e', 286], ['f', 183], ['g', 46]);
const times = (by, own = {}) =>
  usual.map((m) => ({ label: m.label, mean: m.mean * (own[m.label] ?? by) }));

test('a slow machine is not a regression', () => {
  const { slower, pace } = compare(usual, times(1.6, { a: 2.3 }));
  assert.deepEqual(slower, []);
  assert.equal(pace, 1.6);
});

test('a query that slowed down on its own fails, on a slow machine too', () => {
  for (const by of [0.7, 1, 1.6])
    assert.deepEqual(
      compare(usual, times(by, { c: by < 1 ? 2.1 : by * 2.1 })).slower.map((r) => r.label),
      ['c'],
    );
});

test('everything more than twice as slow is not put down to the machine', () => {
  const { slower, pace } = compare(usual, times(2.5));
  assert.equal(pace, 1);
  assert.equal(slower.length, usual.length);
});
