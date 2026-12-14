// A seeded generator, so the demo data is the same every time it is loaded.
export const HOURS = 72;
let seed = 20261123;
export const rnd = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
export const jitter = (base: number, pct: number) =>
  Math.max(1, Math.round(base * (1 + (rnd() - 0.5) * 2 * pct)));
