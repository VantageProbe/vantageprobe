import type { Db } from './db';
import { NET_METRICS, type Metric } from './chartdata';
import {
  dataNumber,
  HOPS,
  JITTER,
  LOSS,
  PROXY_JITTER,
  PROXY_LATENCY,
  VIA_PROXY,
} from './netnumbers';

export interface NetOption {
  value: Metric;
  label: string;
  unit: string;
}

/** What the runs of a check have measured lately, so a measure stays in the list when the latest run happens to lack it (a run that went round the proxy, a failed run). */
export interface NetSeen {
  path: boolean;
  jitter: boolean;
  hops: boolean;
  proxy: boolean;
  proxyLatency: boolean;
  proxyJitter: boolean;
  /** the connection's TCP counters, read from the agent's kernel */
  tcp: boolean;
}

export async function netSeen(db: Db, orgId: string, checkId: string): Promise<NetSeen> {
  const { rows } = await db.query<Record<keyof NetSeen, boolean | null>>(
    `SELECT bool_or(${LOSS} IS NOT NULL) AS path, bool_or(${JITTER} IS NOT NULL) AS jitter, bool_or(${HOPS} IS NOT NULL) AS hops,
            bool_or(${VIA_PROXY}) AS proxy, bool_or(${PROXY_LATENCY} IS NOT NULL) AS "proxyLatency", bool_or(${PROXY_JITTER} IS NOT NULL) AS "proxyJitter",
            bool_or(${dataNumber('tcp', 'segments_out')} IS NOT NULL) AS tcp
       FROM runs r WHERE r.check_id = $1 AND r.org_id = $2 AND r.ts > now() - interval '7 days' AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false)`,
    [checkId, orgId],
  );
  const { path, jitter, hops, proxy, proxyLatency, proxyJitter, tcp } = rows[0]; // all null when there was no run
  return {
    path: !!path,
    jitter: !!jitter,
    hops: !!hops,
    proxy: !!proxy,
    proxyLatency: !!proxyLatency,
    proxyJitter: !!proxyJitter,
    tcp: !!tcp,
  };
}

/**
 * What the Network chart can plot for a check: the destination's loss, jitter and hop count when the path was measured, the proxy's loss, latency and jitter when runs went through one
 * (found automatically), and the response time. Loss is drawn first; a check with nothing measured falls back to response time.
 */
export function netOptions(seen: NetSeen): { options: NetOption[]; defaults: Metric[] } {
  const pick = (k: keyof typeof NET_METRICS): NetOption => ({
    value: k,
    label: NET_METRICS[k].label,
    unit: NET_METRICS[k].unit,
  });
  const options: NetOption[] = [];
  if (seen.path) options.push(pick('net:loss'));
  if (seen.proxy) options.push(pick('proxy:loss'));
  options.push({ value: 'total', label: 'Response time', unit: 'ms' });
  if (seen.jitter) options.push(pick('net:jitter'));
  if (seen.proxyLatency) options.push(pick('proxy:latency'));
  if (seen.proxyJitter) options.push(pick('proxy:jitter'));
  if (seen.hops) options.push(pick('net:hops'));
  if (seen.tcp)
    options.push(pick('tcp:retrans_pct'), pick('tcp:retrans'), pick('tcp:rtt'), pick('tcp:ooo'));
  const defaults = options
    .filter((o) => o.value === 'net:loss' || o.value === 'proxy:loss')
    .map((o) => o.value);
  return { options, defaults: defaults.length ? defaults : ['total'] };
}
