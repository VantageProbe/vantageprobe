/**
 * What a run measured of the network, as SQL on a row `r` of runs: null where it did not. Charts, Explore and Prometheus all read it here, so a
 * number means the same everywhere.
 */

/** A number in the data of the run. */
export const dataNumber = (...path: string[]): string => {
  const at = `r.extra #> '{data,${path.join(',')}}'`;
  return `(CASE WHEN jsonb_typeof(${at}) = 'number' THEN (${at})::float8 END)`;
};

/** Did the run go through a proxy? */
export const VIA_PROXY = `(r.extra #> '{data,proxy,used}' = 'true'::jsonb)`;
const ofProxy = (sql: string): string => `(CASE WHEN ${VIA_PROXY} THEN ${sql} END)`;

export const LOSS = 'r.dest_loss_pct';
/** A check that does not measure jitter itself has that of the path to its destination. */
export const JITTER = `COALESCE(${dataNumber('jitter_ms')}, ${dataNumber('path_jitter_ms')})`;
export const HOPS = dataNumber('hop_count');
/** Older agents say nothing about the loss when there was none: that they measured shows in how many connections they tried. */
export const PROXY_LOSS = ofProxy(
  `COALESCE(${dataNumber('proxy', 'loss_pct')}, CASE WHEN ${dataNumber('proxy', 'sent')} > 0 THEN 0 END)`,
);
export const PROXY_LATENCY = ofProxy(dataNumber('proxy', 'avg_ms'));
export const PROXY_JITTER = ofProxy(dataNumber('proxy', 'jitter_ms'));
