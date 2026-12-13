import { VITALS, rate } from './vitals';

// An experience score for one web run: a single number a person can read, made of parts they can
// see. It is not a black box: each part says what it
// measured, how much it could have contributed and how much it did. A part that does not apply to
// the run (no vitals were measured, no browser was
// involved) is left out, and the score is the share of what could have been earned.
//
//   availability  40  the run passed
//   speed         25  how long it took against what this check usually takes on this agent
//   page quality  20  the Core Web Vitals the run measured (good 1, needs work half, poor 0)
//   cleanliness   15  failed requests, HTTP errors and errors in the page's own code
export interface ScorePart {
  key: 'availability' | 'speed' | 'quality' | 'clean';
  label: string;
  earned: number;
  possible: number;
  note: string;
}
export interface Score {
  score: number;
  rating: 'good' | 'ok' | 'poor';
  parts: ScorePart[];
}

export interface ScoreInput {
  status: string;
  duration_ms: number | null;
  /** Median duration of recent passing runs of this check on this agent; null when there is not enough history. */
  baseline_ms: number | null;
  /** Worst value of each vital the run measured (lcp_ms, cls, inp_ms, ...). */
  vitals?: Record<string, number> | null;
  /** Counts from a browser run; undefined when the run had no browser. */
  network?: {
    failed?: number;
    http_errors?: number;
    console_errors?: number;
    page_errors?: number;
  } | null;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const r1 = (n: number) => Math.round(n * 10) / 10;

export function webExperience(i: ScoreInput): Score {
  const parts: ScorePart[] = [];
  const passed = i.status === 'passed';
  parts.push({
    key: 'availability',
    label: 'Availability',
    earned: passed ? 40 : 0,
    possible: 40,
    note: passed ? 'The run passed.' : 'The run failed.',
  });

  if (i.duration_ms !== null && i.duration_ms !== undefined) {
    if (i.baseline_ms && i.baseline_ms > 0) {
      const ratio = i.duration_ms / i.baseline_ms;
      const earned = ratio <= 1.25 ? 25 : ratio >= 3 ? 0 : 25 * (1 - (ratio - 1.25) / 1.75);
      parts.push({
        key: 'speed',
        label: 'Speed',
        earned: r1(earned),
        possible: 25,
        note:
          ratio <= 1.25
            ? `${Math.round(i.duration_ms)} ms, in line with the usual ${Math.round(i.baseline_ms)} ms.`
            : `${Math.round(i.duration_ms)} ms, ${ratio.toFixed(1)} times the usual ${Math.round(i.baseline_ms)} ms.`,
      });
    } else {
      parts.push({
        key: 'speed',
        label: 'Speed',
        earned: passed ? 25 : 0,
        possible: 25,
        note: 'Not enough history yet to say what is usual, so a passing run counts as fast.',
      });
    }
  }

  const measured = VITALS.filter((v) => v.core && typeof i.vitals?.[v.key] === 'number');
  if (measured.length) {
    const pts: number[] = measured.map((v) => {
      const r = rate(v, i.vitals![v.key]);
      return r === 'good' ? 1 : r === 'ok' ? 0.5 : 0;
    });
    const worst = measured
      .filter((_v, k) => pts[k] < 1)
      .map((v) => `${v.short} ${rate(v, i.vitals![v.key]) === 'poor' ? 'poor' : 'needs work'}`);
    parts.push({
      key: 'quality',
      label: 'Page quality',
      earned: r1((20 * pts.reduce((a, b) => a + b, 0)) / pts.length),
      possible: 20,
      note: worst.length
        ? `${worst.join(', ')}.`
        : `${measured.map((v) => v.short).join(', ')} all good.`,
    });
  }

  if (i.network) {
    const f = i.network.failed ?? 0,
      h = i.network.http_errors ?? 0,
      c = i.network.console_errors ?? 0,
      p = i.network.page_errors ?? 0;
    const penalty = clamp(3 * f + 2 * h + c + 3 * p, 0, 15);
    const what = [
      f && `${f} failed request${f === 1 ? '' : 's'}`,
      h && `${h} HTTP error${h === 1 ? '' : 's'}`,
      c && `${c} console error${c === 1 ? '' : 's'}`,
      p && `${p} error${p === 1 ? '' : 's'} in the page's code`,
    ].filter(Boolean);
    parts.push({
      key: 'clean',
      label: 'Cleanliness',
      earned: 15 - penalty,
      possible: 15,
      note: what.length ? `${what.join(', ')}.` : 'No failed requests or errors.',
    });
  }

  const earned = parts.reduce((a, p) => a + p.earned, 0),
    possible = parts.reduce((a, p) => a + p.possible, 0);
  const score = Math.round((100 * earned) / possible);
  return { score, rating: score >= 85 ? 'good' : score >= 60 ? 'ok' : 'poor', parts };
}
