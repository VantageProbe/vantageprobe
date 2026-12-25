// Compares one run of scale-bench.mjs with an earlier one (the previous release's), so a change that makes a hot query slower is caught even
// when it is still under the fixed limits.
//
// A query fails when it is both clearly slower in proportion (RATIO) and slower by enough milliseconds to be more than noise (FLOOR_MS): a
// query that went from 0.4 ms to 1.1 ms is nearly three times as slow and nobody will ever notice, and one that went from 200 ms to 250 ms
// is within the noise of a shared CI machine, but 40 ms to 120 ms is a real regression.
//
// CI machines are not equally fast: on a slow one every query takes half as long again, and one of them then crosses the line by chance. So the
// pace of the machine, the middle change over all queries, is allowed for first. A query that slowed down on its own still stands out from it.
// A pace beyond RATIO is not put down to the machine: then everything has become slower, and that fails.

export const RATIO = 2;
export const FLOOR_MS = 25;
/** The pace is read from queries that take at least this long (shorter ones are mostly noise), and only from this many or more. */
const PACE_MIN_MS = 10;
const PACE_MIN_QUERIES = 5;

/** The label a measurement is compared under: the label without the numbers that come from the size of the run ("3 pairs"). */
export const key = (label) => label.replace(/\s+\d[\d,.]*\s+\w+$/, '').trim();

/** How much slower this machine is than the one of the earlier run: 1 when it is as fast, faster, or when it cannot be told. */
function paceOf(rows, ratio) {
  const changes = rows
    .filter((r) => r.change !== null && r.before >= PACE_MIN_MS)
    .map((r) => r.change)
    .sort((a, b) => a - b);
  if (changes.length < PACE_MIN_QUERIES) return 1;
  const mid = changes.length >> 1;
  const middle = changes.length % 2 ? changes[mid] : (changes[mid - 1] + changes[mid]) / 2;
  return middle > ratio ? 1 : Math.max(1, middle);
}

/**
 * @param {{label: string, mean: number}[]} baseline measurements of the earlier run
 * @param {{label: string, mean: number}[]} current  measurements of this run
 * @returns {{rows: {label: string, before: number | null, after: number, change: number | null, slower: boolean}[], slower: object[], pace: number}}
 */
export function compare(baseline, current, { ratio = RATIO, floorMs = FLOOR_MS } = {}) {
  const before = new Map(baseline.map((m) => [key(m.label), m.mean]));
  const measured = current.map((m) => {
    const was = before.get(key(m.label)) ?? null;
    const change = was === null || was === 0 ? null : m.mean / was;
    return { label: m.label, before: was, after: m.mean, change };
  });
  const pace = paceOf(measured, ratio);
  const rows = measured.map((r) => {
    const expected = r.before === null ? null : r.before * pace;
    const slower =
      expected !== null && r.after > expected * ratio && r.after - expected > floorMs;
    return { ...r, slower };
  });
  return { rows, slower: rows.filter((r) => r.slower), pace };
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
