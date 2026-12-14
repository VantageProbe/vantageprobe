import type { Db } from './db';
import { NET_METRICS, type Metric } from './chartdata';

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
  const num = (p: string) => `jsonb_typeof(extra #> '{data,${p}}') = 'number'`;
  const used = `extra #> '{data,proxy,used}' = 'true'::jsonb`;
  const r = (
    await db.query(
      `SELECT coalesce(bool_or(dest_loss_pct IS NOT NULL), false) AS path, coalesce(bool_or(${num('jitter_ms')}), false) AS jitter, coalesce(bool_or(${num('hop_count')}), false) AS hops,
              coalesce(bool_or(${used}), false) AS proxy, coalesce(bool_or(${used} AND ${num('proxy,avg_ms')}), false) AS proxy_latency, coalesce(bool_or(${used} AND ${num('proxy,jitter_ms')}), false) AS proxy_jitter,
              coalesce(bool_or(${num('tcp,segments_out')}), false) AS tcp
         FROM runs WHERE check_id = $1 AND org_id = $2 AND ts > now() - interval '7 days' AND NOT COALESCE(maintenance, false) AND NOT COALESCE(manual, false)`,
      [checkId, orgId],
    )
  ).rows[0];
  return {
    path: r.path,
    jitter: r.jitter,
    hops: r.hops,
    proxy: r.proxy,
    proxyLatency: r.proxy_latency,
    proxyJitter: r.proxy_jitter,
    tcp: r.tcp,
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
