// Compares one run of scale-bench.mjs with an earlier one (the previous release's), so a change that makes a hot query slower is caught even
// when it is still under the fixed limits.
//
// A query fails when it is both clearly slower in proportion (RATIO) and slower by enough milliseconds to be more than noise (FLOOR_MS): a
// query that went from 0.4 ms to 1.1 ms is nearly three times as slow and nobody will ever notice, and one that went from 200 ms to 250 ms
// is within the noise of a shared CI machine, but 40 ms to 120 ms is a real regression.

export const RATIO = 2;
export const FLOOR_MS = 25;

/** The label a measurement is compared under: the label without the numbers that come from the size of the run ("3 pairs"). */
export const key = (label) => label.replace(/\s+\d[\d,.]*\s+\w+$/, '').trim();

/**
 * @param {{label: string, mean: number}[]} baseline measurements of the earlier run
 * @param {{label: string, mean: number}[]} current  measurements of this run
 * @returns {{rows: {label: string, before: number | null, after: number, change: number | null, slower: boolean}[], slower: object[]}}
 */
export function compare(baseline, current, { ratio = RATIO, floorMs = FLOOR_MS } = {}) {
  const before = new Map(baseline.map((m) => [key(m.label), m.mean]));
  const rows = current.map((m) => {
    const was = before.get(key(m.label)) ?? null;
    const change = was === null || was === 0 ? null : m.mean / was;
    const slower = was !== null && m.mean > was * ratio && m.mean - was > floorMs;
    return { label: m.label, before: was, after: m.mean, change, slower };
  });
  return { rows, slower: rows.filter((r) => r.slower) };
}

/** A table of the comparison, one query a line. */
export function table(rows) {
  const ms = (v) => (v === null ? '      –' : `${v.toFixed(1).padStart(7)}`);
  return rows
    .map(
      (r) =>
        `${r.label.padEnd(46)} ${ms(r.before)} ms → ${ms(r.after)} ms ${r.change === null ? '' : `(${r.change.toFixed(2)}×)`}${r.slower ? '  SLOWER' : ''}`,
    )
    .join('\n');
}
