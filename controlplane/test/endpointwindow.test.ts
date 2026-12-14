import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { binFor, windowFrom } from '../src/endpointwindow';

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

describe('the stretch of time a device shows', () => {
  it('is the last 24 hours unless something else is asked for', () => {
    const w = windowFrom({}, NOW);
    assert.deepEqual([w.preset, w.to - w.from], ['24h', 86400e3]);
    assert.equal(w.to, NOW);
    assert.equal(windowFrom({ range: 'nonsense' }, NOW).preset, '24h');
  });

  it('takes a preset by name, including the old 7d link', () => {
    assert.equal(windowFrom({ range: '7d' }, NOW).from, NOW - 7 * 86400e3);
    assert.equal(windowFrom({ range: '1h' }, NOW).preset, '1h');
  });

  it('takes a window chosen by hand, and says it is not a preset', () => {
    const w = windowFrom({ from: String(NOW - 3 * 3600e3), to: String(NOW - 3600e3) }, NOW);
    assert.equal(w.preset, '');
    assert.equal(w.to - w.from, 2 * 3600e3);
  });

  it('keeps a window out of the future, and short of 90 days', () => {
    assert.equal(windowFrom({ from: String(NOW - 3600e3), to: String(NOW + 9e9) }, NOW).to, NOW);
    const long = windowFrom({ from: '0', to: String(NOW) }, NOW);
    assert.equal(long.to - long.from, 90 * 86400e3);
  });

  it('widens a window too small to draw instead of refusing it', () => {
    const w = windowFrom({ from: String(NOW - 5000), to: String(NOW - 4000) }, NOW);
    assert.equal(w.to - w.from, 5 * 60e3);
  });

  it('falls back to a preset when a bound is not a number', () => {
    assert.equal(windowFrom({ from: 'x', to: 'y', range: '6h' }, NOW).preset, '6h');
    assert.equal(windowFrom({ from: String(NOW) }, NOW).preset, '24h');
  });

  it('cuts every window into a few hundred points at most', () => {
    for (const span of [5 * 60e3, 3600e3, 86400e3, 7 * 86400e3, 90 * 86400e3])
      assert.ok(span / 1000 / binFor(span) <= 720 || binFor(span) === 86400, String(span));
    assert.equal(binFor(86400e3), 120);
    assert.equal(binFor(3600e3), 60);
  });
});
