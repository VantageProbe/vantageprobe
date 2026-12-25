/**
 * Whether the network path of a run is still to come. A run is reported the moment it is over, and its path follows when it has been traced
 * (runadditions.ts). Until then it says path_pending. A path that has not come a few minutes after the run is not coming any more: the agent
 * was stopped, or the path got lost.
 */

const WAIT_MS = 180_000;

/** For a run that has been read. */
export const awaitsPath = (
  r: { path_pending: boolean | null; ts: Date | string; duration_ms: number | null },
  now = Date.now(),
): boolean =>
  r.path_pending === true && now < new Date(r.ts).getTime() + Number(r.duration_ms ?? 0) + WAIT_MS;

/** The same in SQL, for a row `r` of runs or run_latest. */
export const AWAITS_PATH = `(r.path_pending IS TRUE AND r.ts > now() - make_interval(secs => ${WAIT_MS / 1000} + COALESCE(r.duration_ms, 0) / 1000.0))`;
