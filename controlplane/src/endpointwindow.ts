/** The stretch of time a device's charts show: a preset ("the last 24 hours") or any window chosen by dragging across a chart. */

export const WINDOW_PRESETS: Record<string, number> = {
  '1h': 3600e3,
  '6h': 6 * 3600e3,
  '24h': 86400e3,
  '7d': 7 * 86400e3,
  '30d': 30 * 86400e3,
};

const MIN_SPAN = 5 * 60e3; // anything shorter has too few samples to say anything
const MAX_SPAN = 90 * 86400e3;
// the bucket sizes a window is cut into, in seconds: the smallest one that gives at most about 720 points
const BUCKETS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

export interface DeviceWindow {
  from: number;
  to: number;
  /** The preset this is ("24h"), or "" for a window chosen by hand. */
  preset: string;
  /** Seconds per point. */
  bin: number;
}

export function binFor(spanMs: number): number {
  const ideal = spanMs / 1000 / 720;
  return BUCKETS.find((b) => b >= ideal) ?? BUCKETS[BUCKETS.length - 1];
}

/**
 * The window a request asks for: `from` and `to` (milliseconds since 1970) when both make sense, else the `range` preset, else the last
 * 24 hours. A window is never longer than 90 days, never shorter than five minutes, and never reaches into the future.
 */
export function windowFrom(q: Record<string, unknown>, now = Date.now()): DeviceWindow {
  const from = Number(q.from);
  const to = Number(q.to);
  if (q.from !== undefined && q.to !== undefined && Number.isFinite(from) && Number.isFinite(to)) {
    const end = Math.min(to, now);
    const start = Math.max(from, end - MAX_SPAN);
    if (end - start >= MIN_SPAN)
      return { from: start, to: end, preset: '', bin: binFor(end - start) };
    // a window too small to draw is widened around its middle, not refused
    const mid = (from + to) / 2;
    const e = Math.min(now, mid + MIN_SPAN / 2);
    return { from: e - MIN_SPAN, to: e, preset: '', bin: binFor(MIN_SPAN) };
  }
  const key = String(q.range ?? '');
  const preset = Object.hasOwn(WINDOW_PRESETS, key) ? key : '24h';
  const span = WINDOW_PRESETS[preset];
  return { from: now - span, to: now, preset, bin: binFor(span) };
}
