import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivate } from './ipinfo';

/**
 * The outside view of an incident: is it just your vantage points, or does the wider internet's
 * routing show it too? Your agents only ever see their own paths.
 * Public BGP data from RIPEstat (RIPE NCC's route collectors) can say two things no agent can: how
 * many of the world's collectors can see the destination's
 * address range at all, and whether the network your failing paths cross has stopped announcing
 * address ranges. Routing only: it cannot see an application that
 * is down on a healthy network, so a normal result narrows the cause rather than clearing the
 * service. Off unless OUTSIDE_DATA=ripestat, because it sends the
 * destination address and an AS number to a service outside your installation.
 */
export type Fetcher = (url: string, signal: AbortSignal) => Promise<unknown>;
export const httpJson: Fetcher = async (url, signal) => {
  const r = await fetch(url, {
    signal,
    headers: { 'user-agent': 'VantageProbe', accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

export interface Finding {
  tone: 'ok' | 'warn' | 'bad';
  text: string;
}
export interface Corroboration {
  /** outside: the wider internet shows it too. inside: routing looks normal from outside. unknown: not enough to say. */
  verdict: 'outside' | 'inside' | 'unknown';
  findings: Finding[];
  source: string;
  checkedAt: Date;
}
export interface Visibility {
  prefix: string;
  origin: number | null;
  seeing: number;
  total: number;
  pct: number;
  family: 4 | 6;
  lastSeen: Date | null;
}
export interface Withdrawals {
  total: number;
  withdrawn: number;
  sample: string[];
  since: Date;
}

const BASE = 'https://stat.ripe.net/data';
export const MIN_PEERS = 20; // fewer collectors than this is too few to judge visibility by
const TTL = 5 * 60_000,
  ERR_TTL = 60_000,
  TIMEOUT = 5000;

const iso = (d: Date) => d.toISOString().slice(0, 19);
const num = (v: unknown): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? n : null;
};

export class OutsideView {
  private cache = new Map<string, { at: number; ttl: number; value: unknown }>();
  private inflight = new Map<string, Promise<unknown>>();
  constructor(
    readonly enabled: boolean,
    private fetcher: Fetcher = httpJson,
    private resolve4: (host: string) => Promise<string | null> = defaultResolve4,
    private now: () => number = Date.now,
  ) {}

  private async get(key: string, url: string): Promise<unknown> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < hit.ttl) {
      if (hit.value instanceof Error) throw hit.value;
      return hit.value;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT);
      try {
        const v = await this.fetcher(url, ctl.signal);
        this.set(key, v, TTL);
        return v;
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        this.set(key, err, ERR_TTL);
        throw err;
      } finally {
        clearTimeout(timer);
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }
  private set(key: string, value: unknown, ttl: number) {
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(key, { at: this.now(), ttl, value });
  }

  /** How many of RIPE's route collectors see the address range that contains `ip`. null when the answer is not usable. */
  async visibility(ip: string): Promise<Visibility | null> {
    const d = (
      (await this.get(
        `vis:${ip}`,
        `${BASE}/routing-status/data.json?resource=${encodeURIComponent(ip)}`,
      )) as { data?: Record<string, any> }
    )?.data;
    if (!d || typeof d !== 'object') return null;
    const family = net.isIPv6(ip) ? 6 : 4;
    const v = d.visibility?.[`v${family}`];
    const total = num(v?.total_ris_peers),
      seeing = num(v?.ris_peers_seeing);
    if (total === null || seeing === null || total <= 0) return null;
    const prefix =
      typeof d.last_seen?.prefix === 'string'
        ? d.last_seen.prefix
        : typeof d.resource === 'string'
          ? d.resource
          : ip;
    const seen = typeof d.last_seen?.time === 'string' ? Date.parse(d.last_seen.time + 'Z') : NaN;
    return {
      prefix,
      origin: num(d.origins?.[0]?.origin) ?? num(d.last_seen?.origin),
      seeing,
      total,
      pct: Math.round((1000 * seeing) / total) / 10,
      family,
      lastSeen: Number.isFinite(seen) ? new Date(seen) : null,
    };
  }

  /** Address ranges an AS announced during the day before `since` and has stopped announcing. null when the answer is not usable. */
  async withdrawals(asn: number, since: Date): Promise<Withdrawals | null> {
    const start = new Date(Math.floor((since.getTime() - 86_400_000) / 3_600_000) * 3_600_000);
    const d = (
      (await this.get(
        `asn:${asn}:${iso(start)}`,
        `${BASE}/announced-prefixes/data.json?resource=AS${asn}&starttime=${iso(start)}`,
      )) as { data?: Record<string, any> }
    )?.data;
    if (!d || !Array.isArray(d.prefixes) || typeof d.latest_time !== 'string') return null;
    const latest = Date.parse(d.latest_time + 'Z');
    if (!Number.isFinite(latest)) return null;
    let total = 0,
      withdrawn = 0;
    const sample: string[] = [];
    for (const p of d.prefixes as { prefix?: string; timelines?: { endtime?: string }[] }[]) {
      const ends = (p.timelines ?? [])
        .map((t) => Date.parse(String(t.endtime) + 'Z'))
        .filter(Number.isFinite);
      if (!ends.length || typeof p.prefix !== 'string') continue;
      total++;
      if (Math.max(...ends) < latest - 60_000) {
        withdrawn++;
        if (sample.length < 3) sample.push(p.prefix);
      }
    }
    return { total, withdrawn, sample, since: start };
  }

  /** What the public routing data says about an incident on `target` (a URL, host or host:port), with an upstream network suspected or not. */
  async assess(
    target: string,
    suspectAsn: { asn: number; org: string | null } | null,
    started: Date,
  ): Promise<Corroboration | null> {
    if (!this.enabled) return null;
    const findings: Finding[] = [];
    let outside = false,
      inside = false,
      answered = false;
    const host = hostOf(target);
    const ip = host ? (net.isIP(host) ? host : await this.resolve4(host).catch(() => null)) : null;
    if (host && !ip)
      findings.push({
        tone: 'warn',
        text: `${host} could not be resolved from the control plane, so its routing could not be looked up.`,
      });
    if (ip && isPrivate(ip))
      findings.push({
        tone: 'ok',
        text: `${host} is on a private network, so there is nothing for the public internet to see.`,
      });
    else if (ip) {
      const v = await this.visibility(ip).catch(() => null);
      if (!v) findings.push({ tone: 'warn', text: `No usable routing data came back for ${ip}.` });
      else {
        answered = true;
        const who = `${v.prefix}${v.origin ? `, announced by AS${v.origin}` : ''}`;
        if (v.seeing === 0 && v.total >= MIN_PEERS) {
          const recent = v.lastSeen && this.now() - v.lastSeen.getTime() < 7 * 86_400_000;
          if (recent) {
            outside = true;
            findings.push({
              tone: 'bad',
              text: `No route collector sees an address range containing ${ip} now. One was announced until ${v.lastSeen!.toISOString().slice(0, 16).replace('T', ' ')} UTC (${v.prefix}${v.origin ? `, AS${v.origin}` : ''}), so its routes have been withdrawn beyond your network.`,
            });
          } else
            findings.push({
              tone: 'warn',
              text: v.lastSeen
                ? `No address range containing ${ip} has been announced since ${v.lastSeen.toISOString().slice(0, 10)}, long before this incident.`
                : `No route collector has ever seen an address range containing ${ip}: it is not a public address, or it is not announced on the internet. Nothing to compare.`,
            });
        } else if (v.total < MIN_PEERS)
          findings.push({
            tone: 'warn',
            text: `Only ${v.total} route collectors report on ${who}, too few to judge by.`,
          });
        else if (v.pct >= 98) {
          inside = true;
          findings.push({
            tone: 'ok',
            text: `${v.seeing} of ${v.total} route collectors (${v.pct}%) see ${who}: its routing looks normal from the wider internet.`,
          });
        } else if (v.pct >= 90)
          findings.push({
            tone: 'warn',
            text: `${v.seeing} of ${v.total} route collectors (${v.pct}%) see ${who}: slightly fewer than usual.`,
          });
        else {
          outside = true;
          findings.push({
            tone: 'bad',
            text: `Only ${v.seeing} of ${v.total} route collectors (${v.pct}%) see ${who}. It is usually seen by nearly all of them, so its routes are withdrawn or filtered beyond your network.`,
          });
        }
      }
    }
    if (suspectAsn) {
      const w = await this.withdrawals(suspectAsn.asn, started).catch(() => null);
      const name = `${suspectAsn.org ? suspectAsn.org + ' ' : ''}(AS${suspectAsn.asn})`;
      if (!w)
        findings.push({ tone: 'warn', text: `No usable routing data came back for ${name}.` });
      else if (w.total) {
        answered = true;
        const share = (100 * w.withdrawn) / w.total;
        if (w.withdrawn >= 2 && share >= 25) {
          outside = true;
          findings.push({
            tone: 'bad',
            text: `${name} stopped announcing ${w.withdrawn} of its ${w.total} address ranges since ${w.since.toISOString().slice(0, 16).replace('T', ' ')} UTC (${w.sample.join(', ')}${w.withdrawn > w.sample.length ? ', …' : ''}).`,
          });
        } else if (w.withdrawn >= 3 && share >= 10)
          findings.push({
            tone: 'warn',
            text: `${name} stopped announcing ${w.withdrawn} of its ${w.total} address ranges since ${w.since.toISOString().slice(0, 16).replace('T', ' ')} UTC (${w.sample.join(', ')}).`,
          });
        else
          findings.push({
            tone: 'ok',
            text: `${name} still announces ${w.total - w.withdrawn} of its ${w.total} address ranges${w.withdrawn ? ` (${w.withdrawn} withdrawn, ${Math.round(share)}%: ordinary churn)` : ': no sign of a withdrawal'}.`,
          });
      }
    }
    if (!findings.length) return null;
    return {
      verdict: outside ? 'outside' : inside && answered ? 'inside' : 'unknown',
      findings,
      source: 'RIPEstat (RIPE NCC route collectors)',
      checkedAt: new Date(this.now()),
    };
  }
}

async function defaultResolve4(host: string): Promise<string | null> {
  return (await dns.resolve4(host))[0] ?? null;
}

/** The host of a check target: a URL, host:port, or a bare host or address. */
export function hostOf(target: string): string | null {
  const t = target.trim();
  if (!t) return null;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t))
      return new URL(t).hostname.replace(/^\[|\]$/g, '') || null;
  } catch {
    return null;
  }
  const m = /^\[([0-9a-f:]+)\](?::\d+)?$/i.exec(t);
  if (m) return m[1];
  if (net.isIP(t)) return t;
  const h = t.replace(/\/.*$/, '').replace(/:\d+$/, '');
  return /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(h) ? h : null;
}
