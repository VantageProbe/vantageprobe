import { decodePng, encodePng, type PngError, type Raster } from './png';

/** How much two screenshots differ. */
export interface Comparison {
  status: 'match' | 'diff' | 'size';
  width: number;
  height: number; // the new picture
  baseWidth: number;
  baseHeight: number;
  changedPx: number;
  diffPct: number; // share of pixels that changed, in percent
  diff?: Buffer; // a picture of what changed (changed pixels in red over the faded baseline); only when something did
}

export const DEFAULT_TOLERANCE_PCT = 0.1;
/** A pixel counts as changed when any channel moved by more than this (of 255): enough to ignore the dithering of gradients and font smoothing noise. */
export const PIXEL_THRESHOLD = 24;

/**
 * Compares a screenshot with its baseline. Pictures of different sizes do not match (a page that
 * got longer is a change) and are not compared pixel by pixel.
 * The result is a `diff` when more than `tolerancePct` of the pixels changed.
 */
export function compareImages(
  base: Raster,
  cur: Raster,
  tolerancePct = DEFAULT_TOLERANCE_PCT,
  threshold = PIXEL_THRESHOLD,
): Comparison {
  const out = {
    width: cur.width,
    height: cur.height,
    baseWidth: base.width,
    baseHeight: base.height,
  };
  if (base.width !== cur.width || base.height !== cur.height)
    return {
      ...out,
      status: 'size',
      changedPx: Math.max(base.width * base.height, cur.width * cur.height),
      diffPct: 100,
    };
  const n = cur.width * cur.height;
  const a = base.data,
    b = cur.data;
  const mark = new Uint8Array(a.length);
  let changed = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const d = Math.max(
      Math.abs(a[o] - b[o]),
      Math.abs(a[o + 1] - b[o + 1]),
      Math.abs(a[o + 2] - b[o + 2]),
      Math.abs(a[o + 3] - b[o + 3]),
    );
    if (d > threshold) {
      changed++;
      mark[o] = 255;
      mark[o + 1] = 0;
      mark[o + 2] = 60;
      mark[o + 3] = 255;
    } else {
      // the unchanged page, faded so the changes stand out
      const g = (a[o] * 0.3 + a[o + 1] * 0.59 + a[o + 2] * 0.11) | 0;
      const v = 235 - (((235 - g) * 0.35) | 0);
      mark[o] = mark[o + 1] = mark[o + 2] = v;
      mark[o + 3] = 255;
    }
  }
  const diffPct = n ? Math.round((changed / n) * 100 * 1000) / 1000 : 0;
  const status = diffPct > tolerancePct ? 'diff' : 'match';
  return {
    ...out,
    status,
    changedPx: changed,
    diffPct,
    ...(changed ? { diff: encodePng({ width: cur.width, height: cur.height, data: mark }) } : {}),
  };
}

/** Compares two PNG files. A baseline that cannot be read is reported as an error so the caller can replace it. */
export function comparePng(
  baseline: Buffer,
  current: Buffer,
  tolerancePct?: number,
): Comparison | { error: string; which: 'baseline' | 'current' } {
  let cur: Raster;
  let base: Raster;
  try {
    cur = decodePng(current);
  } catch (e) {
    return { error: (e as PngError).message, which: 'current' };
  }
  try {
    base = decodePng(baseline);
  } catch (e) {
    return { error: (e as PngError).message, which: 'baseline' };
  }
  return compareImages(base, cur, tolerancePct);
}
