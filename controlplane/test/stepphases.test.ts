import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  arrangeSteps,
  normalizeHistory,
  normalizeSteps,
  stepLabel,
  stepsHeading,
  stepsOfRun,
} from '../src/stepphases';
import { stepsChartStatic, type StepPoint } from '../src/pages.charts';

const legacy = [
  { step: 'total', ms: 400 },
  { step: 'dns', ms: 20 },
  { step: 'connect', ms: 30 },
  { step: 'tls', ms: 50 },
  { step: 'ttfb', ms: 300 },
];

describe('the parts of a run’s time', () => {
  it('turns the marks of an older HTTP run into phases that add up to its total', () => {
    const out = normalizeSteps(legacy);
    assert.deepEqual(Object.fromEntries(out.map((s) => [s.step, s.ms])), {
      dns: 20,
      connect: 30,
      tls: 50,
      wait: 200,
      download: 100,
    });
    assert.equal(
      out.reduce((n, s) => n + s.ms, 0),
      400,
      'together they are the 400 ms the request took',
    );
    assert.ok(!out.some((s) => s.step === 'total' || s.step === 'ttfb'));
  });

  it('leaves everything else as it is, and never goes below zero', () => {
    const browser = [
      { step: '0010 Open', ms: 100 },
      { step: 'TOTAL', ms: 100 },
    ];
    assert.deepEqual(normalizeSteps(browser), browser);
    const fresh = [
      { step: 'wait', ms: 90 },
      { step: 'download', ms: 10 },
    ];
    assert.deepEqual(normalizeSteps(fresh), fresh);
    const odd = normalizeSteps([
      { step: 'total', ms: 50 },
      { step: 'ttfb', ms: 80 },
      { step: 'connect', ms: 120 },
    ]);
    assert.ok(odd.every((s) => s.ms >= 0));
  });

  it('keeps the phases a run sent itself, once each, when it also sent the older marks', () => {
    const both = normalizeSteps([
      ...legacy,
      { step: 'wait', ms: 190 },
      { step: 'download', ms: 95 },
    ]);
    assert.deepEqual(both.map((s) => [s.step, s.ms]).sort(), [
      ['connect', 30],
      ['dns', 20],
      ['download', 95],
      ['tls', 50],
      ['wait', 190],
    ]);
  });

  it('puts the stages in the order they happen, and adds the run’s own time as the total', () => {
    const order = arrangeSteps([
      { step: 'download', ms: 1 },
      { step: 'wait', ms: 1 },
      { step: 'tls', ms: 1 },
      { step: 'dns', ms: 1 },
      { step: 'connect', ms: 1 },
    ]).map((s) => s.step);
    assert.deepEqual(order, ['dns', 'connect', 'tls', 'wait', 'download']);
    const rows = stepsOfRun(legacy, 'http', 400);
    assert.deepEqual(
      rows.map((s) => s.step),
      ['dns', 'connect', 'tls', 'wait', 'download', 'TOTAL'],
    );
    assert.equal(rows[rows.length - 1].ms, 400);
    assert.ok(
      !stepsOfRun(
        [
          { step: 'avg', ms: 5 },
          { step: 'max', ms: 9 },
        ],
        'ping',
        5,
      ).some((s) => s.step === 'TOTAL'),
      'average and slowest are not parts of anything',
    );
    assert.deepEqual(
      stepsOfRun(
        [
          { step: 'b', ms: 1 },
          { step: 'a', ms: 2 },
        ],
        'browser',
        3,
      ).map((s) => s.step),
      ['a', 'b'],
      'a browser test’s own steps keep their order and get no extra total',
    );
  });

  it('reads each run of a history on its own', () => {
    const rows = [
      ...legacy.map((s) => ({ uid: 'r1', ts: new Date(), status: 'passed', ...s })),
      { uid: 'r2', ts: new Date(), status: 'passed', step: 'wait', ms: 5 },
    ];
    const out = normalizeHistory(rows);
    assert.equal(out.filter((s) => s.uid === 'r1').length, 5);
    assert.equal(out.filter((s) => s.uid === 'r2').length, 1);
  });

  it('draws the overall line from the run’s own time, not from a sum of its steps', () => {
    const rows: StepPoint[] = [];
    for (let i = 0; i < 3; i++)
      for (const s of normalizeSteps(legacy))
        rows.push({
          uid: 'u' + i,
          ts: new Date(1_700_000_000_000 + i * 60_000),
          status: 'passed',
          step: s.step,
          ms: s.ms,
          duration_ms: 400,
        });
    const svg = String(stepsChartStatic(rows));
    // the axis tops out at 400 (a sum of steps would have reached 800 or more)
    assert.match(svg, />400 ms</);
    assert.ok(
      !/>[5-9]\d\d ms</.test(svg.split('Each step')[0]),
      'the overall chart never goes past what the run took',
    );
  });

  it('names every stage the same way for every kind of check, and leaves a browser test’s own names alone', () => {
    assert.equal(stepLabel('banner', 'smtp'), 'Banner');
    assert.equal(stepLabel('log in', 'postgres'), 'Log in');
    assert.equal(stepLabel('find the registry', 'domain'), 'Find the registry');
    assert.equal(stepLabel('avg', 'ping'), 'Average');
    assert.equal(stepLabel('something new', 'smtp'), 'Something new');
    assert.equal(
      stepLabel('0080 Review cart', 'browser'),
      'Review cart',
      'the ordering number is left off',
    );
    assert.equal(stepLabel('Review cart', 'browser'), 'Review cart');
    assert.equal(stepLabel('2024', 'browser'), '2024', 'a name that is only a number stays');
    assert.equal(stepLabel('login', 'browser'), 'login', 'the test’s own step is shown as written');
    assert.equal(stepLabel('TOTAL', 'http'), 'Total');
    assert.deepEqual(['http', 'browser', 'ping', 'perf'].map(stepsHeading), [
      'Timing breakdown',
      'Steps',
      'Timings',
      'Timings',
    ]);
  });

  it('puts the domain’s two stages and the voice test’s figures in the order a reader expects', () => {
    assert.deepEqual(
      arrangeSteps([
        { step: 'ask the registry', ms: 1 },
        { step: 'find the registry', ms: 1 },
      ]).map((s) => s.step),
      ['find the registry', 'ask the registry'],
    );
    assert.deepEqual(
      arrangeSteps([
        { step: 'jitter', ms: 1 },
        { step: 'rtt', ms: 1 },
      ]).map((s) => s.step),
      ['rtt', 'jitter'],
    );
    // a mail or file server that upgrades to TLS after its greeting: the upgrade comes after the greeting, not before it
    assert.deepEqual(
      arrangeSteps([
        { step: 'auth', ms: 1 },
        { step: 'starttls', ms: 1 },
        { step: 'ehlo', ms: 1 },
        { step: 'banner', ms: 1 },
        { step: 'connect', ms: 1 },
      ]).map((s) => s.step),
      ['connect', 'banner', 'ehlo', 'starttls', 'auth'],
    );
    assert.equal(stepLabel('starttls', 'smtp'), 'STARTTLS');
  });
});
