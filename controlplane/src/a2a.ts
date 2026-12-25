import net from 'node:net';
import type { Db } from './db';

/**
 * Agent-to-agent tests. An agent that runs the echo responder says so in its heartbeat (the port,
 * and an address if the one the control plane sees it connect from is not the
 * one others should use). A check of type a2a asks each agent that runs it to measure the path to
 * every other agent that is listening; the control plane works out that list
 * when the agent leases the job, together with the team's key, so nobody copies addresses or keys
 * by hand.
 */
export interface PeerTarget {
  id: string;
  name: string;
  host: string;
  port: number;
  key: string;
}
export type PathStatus = 'ok' | 'bad' | 'unreachable';
export type PathClass = '' | 'refused' | 'filtered' | 'udp-blocked';
export interface PathResult {
  id: string;
  name: string;
  host: string;
  port: number;
  status: PathStatus;
  class: PathClass;
  error: string;
  sent: number;
  received: number;
  loss: number;
  fwd: number | null;
  ret: number | null;
  rtt: number | null;
  rttMin: number | null;
  rttMax: number | null;
  jitter: number | null;
  mos: number | null;
  up: number | null;
  down: number | null;
  /** Half the fastest round trip: the one-way delay if both directions were equal. */
  oneWay: number | null;
  /** Slowest minus fastest delay each way, from the other agent's receive stamps (clock offset cancels). */
  spreadFwd: number | null;
  spreadRet: number | null;
}

/** An address others may use for an agent: a host name or an IP, nothing else. */
export function cleanAddress(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const a = v.trim();
  if (!a || a.length > 253) return null;
  if (net.isIP(a)) return a;
  return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
    a,
  )
    ? a.toLowerCase()
    : null;
}

/** What a heartbeat says about the responder: a port, and an address. Anything unusable is no responder. */
export function readEcho(body: unknown): { port: number | null; address: string | null } {
  const e = (body as { echo?: { port?: unknown; address?: unknown } } | null | undefined)?.echo;
  const port = Number(e?.port);
  if (!e || typeof e !== 'object' || !Number.isInteger(port) || port < 1 || port > 65535)
    return { port: null, address: null };
  return { port, address: cleanAddress(e.address) };
}

const MODES = ['all', 'pick'];

/** The agents of a team that answer echoes now: enabled, seen in the last ten minutes and reachable at an address. Ordered by name. */
export async function echoAgents(db: Pick<Db, 'query'>, orgId: string): Promise<PeerTarget[]> {
  const { rows } = await db.query<PeerTarget>(
    `SELECT a.id, a.name, a.echo_port AS port, COALESCE(NULLIF(a.echo_address, ''), a.seen_ip) AS host, o.echo_key AS key
       FROM agents a JOIN orgs o ON o.id = a.org_id
      WHERE a.org_id = $1 AND a.enabled AND NOT a.system AND a.echo_port IS NOT NULL AND a.last_seen > now() - interval '10 minutes'
        AND COALESCE(NULLIF(a.echo_address, ''), a.seen_ip) IS NOT NULL
      ORDER BY a.name`,
    [orgId],
  );
  return rows;
}

/** Which of them one agent tests: the ones picked for the check, or all of them; never itself; at most 200. */
export function peersOf(
  agents: PeerTarget[],
  sourceAgent: string,
  config: Record<string, unknown>,
): PeerTarget[] {
  const ids: unknown[] = Array.isArray(config.peer_ids) ? config.peer_ids : [];
  const picked =
    config.peers_mode === 'pick' ? new Set(ids.map((id) => String(id).toLowerCase())) : null;
  return agents.filter((a) => a.id !== sourceAgent && (!picked || picked.has(a.id))).slice(0, 200);
}

const num = (v: unknown, lo: number, hi: number): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isFinite(n)
    ? Math.min(hi, Math.max(lo, Math.round(n * 10) / 10))
    : null;
};
const str = (v: unknown, max: number): string =>
  typeof v === 'string'
    ? v
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
        .replace(/[\u0000-\u001f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';

/** The per-path results an agent reported, cleaned: at most 200 paths, known statuses and classes, bounded numbers, short text. */
export function parsePaths(raw: unknown): PathResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PathResult[] = [];
  for (const p of raw.slice(0, 200)) {
    const r = p as Record<string, unknown>;
    if (!r || typeof r !== 'object') continue;
    const id = str(r.id, 40),
      host = str(r.host, 253);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !host) continue;
    const status = r.status === 'ok' || r.status === 'bad' ? r.status : 'unreachable';
    const cls =
      r.class === 'refused' || r.class === 'filtered' || r.class === 'udp-blocked' ? r.class : '';
    const directional = r.directional === true;
    out.push({
      id,
      name: str(r.name, 80) || host,
      host,
      port: Math.round(num(r.port, 0, 65535) ?? 0),
      status,
      class: cls,
      error: str(r.error, 300),
      sent: Math.round(num(r.sent, 0, 100000) ?? 0),
      received: Math.round(num(r.received, 0, 100000) ?? 0),
      loss: num(r.loss_pct, 0, 100) ?? (status === 'unreachable' ? 100 : 0),
      fwd: directional ? num(r.loss_fwd_pct, 0, 100) : null,
      ret: directional ? num(r.loss_ret_pct, 0, 100) : null,
      rtt: status === 'unreachable' ? null : num(r.rtt_avg_ms, 0, 600000),
      rttMin: status === 'unreachable' ? null : num(r.rtt_min_ms, 0, 600000),
      rttMax: status === 'unreachable' ? null : num(r.rtt_max_ms, 0, 600000),
      jitter: status === 'unreachable' ? null : num(r.jitter_ms, 0, 600000),
      mos: status === 'unreachable' ? null : num(r.mos, 0, 5),
      up: num(r.upload_mbps, 0, 1e6),
      down: num(r.download_mbps, 0, 1e6),
      oneWay: status === 'unreachable' ? null : num(r.one_way_est_ms, 0, 600000),
      spreadFwd: r.delay_per_direction === true ? num(r.delay_spread_fwd_ms, 0, 600000) : null,
      spreadRet: r.delay_per_direction === true ? num(r.delay_spread_ret_ms, 0, 600000) : null,
    });
  }
  return out;
}

/** Paths as they were stored (the shape parsePaths produces), read back for display. Keeps the same bounds, so a damaged row cannot break the page. */
export function storedPaths(raw: unknown): PathResult[] {
  if (!Array.isArray(raw)) return [];
  const out: PathResult[] = [];
  for (const p of raw.slice(0, 200)) {
    const r = p as Record<string, unknown>;
    if (
      !r ||
      typeof r !== 'object' ||
      typeof r.id !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(r.id) ||
      typeof r.host !== 'string' ||
      !r.host
    )
      continue;
    const orNull = (v: unknown, hi: number) =>
      v === null || v === undefined ? null : num(v, 0, hi);
    out.push({
      id: r.id,
      name: str(r.name, 80) || r.host,
      host: str(r.host, 253),
      port: Math.round(num(r.port, 0, 65535) ?? 0),
      status: r.status === 'ok' || r.status === 'bad' ? r.status : 'unreachable',
      class:
        r.class === 'refused' || r.class === 'filtered' || r.class === 'udp-blocked' ? r.class : '',
      error: str(r.error, 300),
      sent: Math.round(num(r.sent, 0, 100000) ?? 0),
      received: Math.round(num(r.received, 0, 100000) ?? 0),
      loss: num(r.loss, 0, 100) ?? 0,
      fwd: orNull(r.fwd, 100),
      ret: orNull(r.ret, 100),
      rtt: orNull(r.rtt, 600000),
      rttMin: orNull(r.rttMin, 600000),
      rttMax: orNull(r.rttMax, 600000),
      jitter: orNull(r.jitter, 600000),
      mos: orNull(r.mos, 5),
      up: orNull(r.up, 1e6),
      down: orNull(r.down, 1e6),
      oneWay: orNull(r.oneWay, 600000),
      spreadFwd: orNull(r.spreadFwd, 600000),
      spreadRet: orNull(r.spreadRet, 600000),
    });
  }
  return out;
}

export { MODES };
