import dns from 'node:dns/promises';
import net from 'node:net';
import type { Db } from './db';

export interface IpInfo {
  asn: number | null;
  org: string | null;
  rdns: string | null;
  /** Two-letter country code the address is registered in. */
  country?: string | null;
}

export interface DnsLike {
  txt(name: string): Promise<string[]>;
  reverse(ip: string): Promise<string[]>;
}

export const systemDns: DnsLike = {
  async txt(name) {
    return (await dns.resolveTxt(name)).map((parts) => parts.join(''));
  },
  reverse: (ip) => dns.reverse(ip),
};

export function isPrivate(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) // CGNAT
    );
  }
  const l = ip.toLowerCase();
  return l === '::1' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd');
}

function expandV6(ip: string): string {
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const missing = ip.includes('::') ? 8 - h.length - t.length : 0;
  return [...h, ...Array(missing).fill('0'), ...t].map((x) => x.padStart(4, '0')).join('');
}

/** Team Cymru origin lookup name for an IP. */
export function cymruName(ip: string): string {
  if (net.isIPv4(ip)) return `${ip.split('.').reverse().join('.')}.origin.asn.cymru.com`;
  return `${expandV6(ip).split('').reverse().join('.')}.origin6.asn.cymru.com`;
}

const orgByAsn = new Map<number, string>();

async function lookupOnline(ip: string, resolver: DnsLike, withRdns: boolean): Promise<IpInfo> {
  const [origin, rdns] = await Promise.all([
    resolver.txt(cymruName(ip)).catch(() => [] as string[]),
    withRdns
      ? resolver
          .reverse(ip)
          .then((r) => r[0] ?? null)
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  // "15169 | 8.8.8.0/24 | US | arin | 1992-12-01"
  const asn = origin[0] ? parseInt(origin[0].split('|')[0].trim().split(/\s+/)[0], 10) : NaN;
  const cc = origin[0]?.split('|')[2]?.trim().toUpperCase();
  const country = cc && /^[A-Z]{2}$/.test(cc) ? cc : null;
  if (!Number.isFinite(asn)) return { asn: null, org: null, rdns, country };
  let org = orgByAsn.get(asn);
  if (!org) {
    const rec = await resolver.txt(`AS${asn}.asn.cymru.com`).catch(() => [] as string[]);
    // "15169 | US | arin | 2000-03-30 | GOOGLE, US"
    org = rec[0] ? rec[0].split('|').slice(4).join('|').trim() : `AS${asn}`;
    orgByAsn.set(asn, org);
  }
  return { asn, org, rdns, country };
}

/**
 * Who the addresses in each of these lists belong to. One that is in several of them is looked up once. A list can do without the names
 * reverse DNS gives.
 */
export async function namesOn(
  db: Db,
  resolver: DnsLike,
  lists: { ips: string[]; reverse: boolean }[],
): Promise<Map<string, IpInfo>[]> {
  const names = async (reverse: boolean): Promise<Map<string, IpInfo>> => {
    const ips = lists.flatMap((l) => (l.reverse === reverse ? l.ips : []));
    return ips.length ? enrichIps(db, ips, resolver, undefined, reverse) : new Map();
  };
  const [named, unnamed] = await Promise.all([names(true), names(false)]);
  return lists.map((l) => (l.reverse ? named : unnamed));
}

/**
 * Labels IPs with ASN, owner and reverse DNS. Results are cached in Postgres for a week.
 * Whole call is bounded by timeoutMs so a slow resolver never delays result ingestion. With `withRdns` false no reverse lookups are made and
 * none of the names it has cached are returned.
 */
export async function enrichIps(
  db: Db,
  ips: string[],
  resolver: DnsLike = systemDns,
  timeoutMs = 4000,
  withRdns = true,
): Promise<Map<string, IpInfo>> {
  const out = new Map<string, IpInfo>();
  const unique = [...new Set(ips)];
  const todo: string[] = [];
  for (const ip of unique) {
    if (isPrivate(ip)) out.set(ip, { asn: null, org: 'private', rdns: null });
    else todo.push(ip);
  }
  if (todo.length) {
    const cached = await db.query(
      `SELECT ip, asn, org, rdns, country FROM ip_info WHERE ip = ANY($1) AND fetched_at > now() - interval '7 days'`,
      [todo],
    );
    for (const r of cached.rows)
      out.set(r.ip, { asn: r.asn, org: r.org, rdns: withRdns ? r.rdns : null, country: r.country });
  }
  const missing = todo.filter((ip) => !out.has(ip));
  if (missing.length) {
    const deadline = new Promise<void>((res) => setTimeout(res, timeoutMs));
    await Promise.race([
      Promise.all(
        missing.map(async (ip) => {
          const info = await lookupOnline(ip, resolver, withRdns);
          out.set(ip, info);
          if (info.asn !== null || info.rdns !== null) {
            await db.query(
              `INSERT INTO ip_info (ip, asn, org, rdns, country) VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (ip) DO UPDATE SET asn=$2, org=$3, rdns=COALESCE($4, ip_info.rdns), country=$5, fetched_at=now()`,
              [ip, info.asn, info.org, info.rdns, info.country ?? null],
            );
          }
        }),
      ),
      deadline,
    ]);
  }
  return out;
}
