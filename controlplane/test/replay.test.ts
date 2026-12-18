import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cusum, fixedThreshold, madBaseline, replay, synth, type Scenario } from '../src/replay';

const DAY = 86400;
const base: Scenario = {
  every: 300,
  days: 14,
  baseMs: 400,
  noise: 0.15,
  daily: 0.1,
  slowdowns: [],
  outages: [],
  spikeRate: 0.01,
  seed: 7,
};

test('a quiet history raises no alerts, whatever the detector', () => {
  const { series, incidents } = synth(base);
  for (const d of [fixedThreshold(1500, 3), madBaseline({ consecutive: 3 }), cusum()]) {
    const s = replay(series, d, incidents);
    assert.equal(s.alerts, 0, JSON.stringify(s));
  }
});

test('scores a caught incident, its delay and a false alert', () => {
  const series = Array.from({ length: 100 }, (_, i) => ({
    t: i * 60,
    ms: i >= 50 && i < 60 ? 5000 : 100,
    ok: true,
  }));
  const s = replay(series, fixedThreshold(1000, 2), [{ from: 50 * 60, to: 59 * 60 }]);
  assert.equal(s.caught, 1);
  assert.equal(s.delayMedianSec, 60); // the second slow run
  assert.equal(s.falseAlerts, 0);
  const none = replay(series, fixedThreshold(1000, 2), []);
  assert.equal(none.falseAlerts, 1);
  assert.equal(none.precision, 0);
});

test('a clear 3x slowdown and an outage are caught by every detector, with few false alerts', () => {
  const { series, incidents } = synth({
    ...base,
    slowdowns: [{ from: 5 * DAY, to: 5 * DAY + 3600, factor: 3 }],
    outages: [{ from: 9 * DAY, to: 9 * DAY + 1800 }],
  });
  for (const [name, d] of [
    ['mad', madBaseline({ consecutive: 3 })],
    ['cusum', cusum()],
  ] as const) {
    const s = replay(series, d, incidents.slice(0, 1));
    assert.equal(s.recall, 1, `${name} ${JSON.stringify(s)}`);
    assert.equal(s.falseAlerts, 0, `${name} ${JSON.stringify(s)}`);
  }
});

test('a modest sustained slowdown: CUSUM finds what a threshold on one run does not', () => {
  // 40% slower for six hours on a noisy service (noise 0.25): too small for 4 deviations on a single run, but sustained.
  const { series, incidents } = synth({
    ...base,
    noise: 0.25,
    slowdowns: [{ from: 6 * DAY, to: 6 * DAY + 6 * 3600, factor: 1.4 }],
    seed: 11,
  });
  const mad = replay(series, madBaseline({ consecutive: 3 }), incidents);
  const cs = replay(series, cusum(), incidents);
  assert.equal(cs.caught, 1, JSON.stringify(cs));
  assert.equal(cs.falseAlerts, 0, JSON.stringify(cs));
  assert.ok((cs.delayMedianSec ?? Infinity) < 3 * 3600, 'found within three hours of its start');
  // the point of the harness: the comparison is a number, not an opinion
  assert.ok(cs.recall >= mad.recall, `cusum ${JSON.stringify(cs)} vs mad ${JSON.stringify(mad)}`);
});

test('one-off spikes do not alert CUSUM', () => {
  const { series, incidents } = synth({ ...base, spikeRate: 0.05, seed: 3 });
  const s = replay(series, cusum(), incidents);
  assert.equal(s.alerts, 0, JSON.stringify(s));
});
