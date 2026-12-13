import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { webExperience } from '../src/experience';

const base = { status: 'passed', duration_ms: 1000, baseline_ms: 1000 };

describe('experience score of a web run', () => {
  it('is 100 for a healthy run at its usual speed with good vitals and a clean page', () => {
    const s = webExperience({
      ...base,
      vitals: { lcp_ms: 1800, cls: 0.02, inp_ms: 120 },
      network: { failed: 0, http_errors: 0, console_errors: 0, page_errors: 0 },
    });
    assert.equal(s.score, 100);
    assert.equal(s.rating, 'good');
    assert.deepEqual(
      s.parts.map((p) => p.key),
      ['availability', 'speed', 'quality', 'clean'],
    );
  });
  it('leaves out the parts that do not apply, so an http check is judged on what it has', () => {
    const s = webExperience(base);
    assert.deepEqual(
      s.parts.map((p) => p.key),
      ['availability', 'speed'],
    );
    assert.equal(s.score, 100);
    assert.equal(
      webExperience({ status: 'passed', duration_ms: null, baseline_ms: null }).parts.length,
      1,
    );
  });
  it('a failed run cannot score well, and says why', () => {
    const s = webExperience({
      ...base,
      status: 'failed',
      vitals: { lcp_ms: 1800 },
      network: { failed: 2 },
    });
    assert.ok(s.score < 60 && s.rating === 'poor', String(s.score));
    assert.match(s.parts[0].note, /failed/);
  });
  it('speed falls from full at 1.25 times the usual to nothing at 3 times', () => {
    const at = (ms: number) =>
      webExperience({ ...base, duration_ms: ms }).parts.find((p) => p.key === 'speed')!;
    assert.equal(at(1250).earned, 25);
    assert.equal(at(3000).earned, 0);
    assert.equal(at(9000).earned, 0);
    const mid = at(2125).earned;
    assert.ok(mid > 11 && mid < 14, String(mid));
    assert.match(at(2500).note, /2\.5 times the usual 1000 ms/);
  });
  it('without history a passing run counts as fast and a failing one does not', () => {
    assert.equal(
      webExperience({ status: 'passed', duration_ms: 5000, baseline_ms: null }).parts[1].earned,
      25,
    );
    assert.equal(
      webExperience({ status: 'failed', duration_ms: 5000, baseline_ms: null }).parts[1].earned,
      0,
    );
  });
  it('rates each core vital: good counts fully, needs work half, poor nothing', () => {
    const q = (v: Record<string, number>) =>
      webExperience({ ...base, vitals: v }).parts.find((p) => p.key === 'quality')!;
    assert.equal(q({ lcp_ms: 2000, cls: 0.05, inp_ms: 100 }).earned, 20);
    assert.equal(q({ lcp_ms: 3000, cls: 0.05, inp_ms: 100 }).earned, 16.7);
    assert.equal(q({ lcp_ms: 9000, cls: 0.5, inp_ms: 900 }).earned, 0);
    assert.match(q({ lcp_ms: 3000, cls: 0.5, inp_ms: 100 }).note, /LCP needs work, CLS poor/);
    assert.equal(
      webExperience({ ...base, vitals: { fcp_ms: 100, ttfb_ms: 100 } }).parts.some(
        (p) => p.key === 'quality',
      ),
      false,
      'only the core vitals count',
    );
  });
  it('takes points off for failed requests and errors, up to the whole part', () => {
    const c = (n: object) =>
      webExperience({ ...base, network: n }).parts.find((p) => p.key === 'clean')!;
    assert.equal(c({ failed: 1 }).earned, 12);
    assert.equal(c({ http_errors: 2, console_errors: 3 }).earned, 8);
    assert.equal(c({ page_errors: 9 }).earned, 0);
    assert.match(
      c({ failed: 1, http_errors: 2, console_errors: 1, page_errors: 1 }).note,
      /1 failed request, 2 HTTP errors, 1 console error, 1 error in the page's code/,
    );
  });
  it('never leaves the 0 to 100 range, whatever it is given', () => {
    for (const status of ['passed', 'failed'])
      for (const ms of [0, 1, 1e9])
        for (const bl of [null, 0, 1, 1e9]) {
          const s = webExperience({
            status,
            duration_ms: ms,
            baseline_ms: bl,
            vitals: { lcp_ms: 1e9, cls: -1 },
            network: { failed: 1e6 },
          }).score;
          assert.ok(Number.isFinite(s) && s >= 0 && s <= 100, `${status} ${ms} ${bl} -> ${s}`);
        }
  });
});
