import dns from 'node:dns/promises';
import dnsCb from 'node:dns';
import { Agent } from 'undici';
import net from 'node:net';

/**
 * Where the control plane may send an alert. A channel's URL is typed in by a person with the right
 * to edit alerts, which is not always a
 * site administrator, so the server must not become a way to reach what only the server can reach.
 * Link-local addresses are always
 * refused: that is where cloud instances keep their credentials (169.254.169.254) and nothing
 * legitimate listens there. Private,
 * loopback and carrier-grade ranges are refused when `blockPrivate` is on (WEBHOOK_BLOCK_PRIVATE),
 * for an installation whose receivers
 * are all on the public internet. They are allowed by default because a webhook to a machine on the
 * same network is the usual setup.
 */
export interface Destination {
  ok: boolean;
  reason?: string;
}

const v4 = (a: string): number[] => a.split('.').map(Number);

/** The 16 bytes of an IPv6 address, or null when it is not one. Understands `::` and a dotted IPv4 tail. */
function v6bytes(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let text = ip.split('%')[0];
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = v4(tail[1]);
    text =
      text.slice(0, -tail[1].length) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = rest === undefined ? [] : rest ? rest.split(':') : [];
  const groups =
    rest === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    const n = parseInt(g, 16);
    out.push((n >> 8) & 255, n & 255);
  }
  return out;
}

/** Addresses where clouds answer instance-credential requests, besides 169.254.0.0/16 (always refused). */
const METADATA_V4 = new Set(['100.100.100.200', '168.63.129.16', '192.0.0.192']);

function classifyV4(ip: string): 'link-local' | 'unspecified' | 'private' | 'public' {
  const [a, b] = v4(ip);
  if (a === 0) return 'unspecified';
  if ((a === 169 && b === 254) || METADATA_V4.has(ip)) return 'link-local';
  if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
    return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // carrier-grade NAT
  return 'public';
}

export function classify(address: string): 'link-local' | 'unspecified' | 'private' | 'public' {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) return classifyV4(ip);
  const b = v6bytes(ip);
  if (!b) return 'public';
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zeros(0, 16)) return 'unspecified';
  // An IPv4 address carried inside an IPv6 one, in any of its spellings: judge the IPv4 address.
  if (zeros(0, 15) && b[15] === 1) return 'private'; // ::1
  const embedded = () => `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  if (zeros(0, 10) && b[10] === 255 && b[11] === 255) return classifyV4(embedded()); // ::ffff:a.b.c.d (also ::ffff:a9fe:a9fe)
  if (zeros(0, 12)) return classifyV4(embedded()); // IPv4-compatible ::a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12))
    return classifyV4(embedded()); // NAT64 64:ff9b::a.b.c.d
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return 'link-local';
  if (b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2) return 'link-local'; // fd00:ec2::254, AWS
  if ((b[0] & 0xfe) === 0xfc) return 'private'; // fc00::/7 unique local
  return 'public';
}

/** Resolves the host of a URL and says whether an alert may be sent there. */
export async function checkDestination(url: string, blockPrivate: boolean): Promise<Destination> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return { ok: false, reason: 'the URL is not valid' };
  }
  let addresses: string[];
  try {
    addresses = net.isIP(host)
      ? [host]
      : (await dns.lookup(host, { all: true })).map((r) => r.address);
  } catch {
    return { ok: true }; // a name that does not resolve fails in the request itself, with its own message
  }
  for (const address of addresses) {
    const reason = judge(host, address, blockPrivate);
    if (reason) return { ok: false, reason };
  }
  return { ok: true };
}

/** Why a request may not go to this address, or null when it may. */
function judge(host: string, address: string, blockPrivate: boolean): string | null {
  const kind = classify(address);
  if (kind === 'link-local' || kind === 'unspecified')
    return `${host} is ${kind === 'link-local' ? 'a link-local address, where cloud instances keep their credentials' : 'not a destination'}; alerts are not sent there`;
  if (kind === 'private' && blockPrivate)
    return `${host} is on a private network and WEBHOOK_BLOCK_PRIVATE is on`;
  return null;
}

/** What the guarded fetch below applies; set once at start-up from the configuration. */
const policy = { blockPrivate: false };
export function configureOutbound(opts: { blockPrivate: boolean }): void {
  policy.blockPrivate = opts.blockPrivate;
}

/** What sending a message to a receiver needs of a fetch: the guarded one below, or a test's stand-in. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: { cancel(): Promise<void> } | null;
}>;

type OutInit = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
};
type OutRes = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: { cancel(): Promise<void> } | null;
  text(): Promise<string>;
};
const MAX_HOPS = 5;

/**
 * An agent whose connections only go to an address that passes the same test as checkDestination, judged at the moment of connecting. The
 * name is resolved here, once, and the connection is made to the address that was just judged, so a name that answers differently the second
 * time (DNS rebinding) cannot send the request somewhere else. A literal IP address never reaches the lookup; checkDestination covers those.
 */
function guardedAgent(blockPrivate: boolean): Agent {
  const lookup = (
    host: string,
    opts: dnsCb.LookupOptions,
    cb: (err: Error | null, address?: string | dnsCb.LookupAddress[], family?: number) => void,
  ) =>
    dnsCb.lookup(host, { ...opts, all: true }, (err, addrs) => {
      if (err) return cb(err);
      for (const a of addrs) {
        const reason = judge(host, a.address, blockPrivate);
        if (reason) return cb(new Error(reason));
      }
      if (opts.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  return new Agent({ connect: { lookup: lookup as never } });
}
const agents = new Map<boolean, Agent>();
const agentFor = (blockPrivate: boolean) => {
  let a = agents.get(blockPrivate);
  if (!a) {
    a = guardedAgent(blockPrivate);
    agents.set(blockPrivate, a);
  }
  return a;
};

/**
 * `fetch` for requests whose address a team member chose (alert webhooks, workflow steps, subscriber
 * webhooks, the model endpoint). It does not follow a redirect blindly: each hop is read, and the
 * address it points at goes through checkDestination before anything is sent there. Without this a
 * public URL that answers 302 to http://169.254.169.254/ would walk past the check on the first URL.
 * The connection itself is made through guardedAgent, which judges the address it connects to, so a name that
 * changes its answer between the check and the connection (DNS rebinding) is covered too.
 */
export async function outboundFetch(
  url: string,
  init: OutInit,
  blockPrivate: boolean = policy.blockPrivate,
): Promise<OutRes> {
  let target = url;
  let method = init.method;
  let body = init.body;
  const headers = { ...init.headers };
  for (let hop = 0; ; hop++) {
    if (hop) {
      const dest = await checkDestination(target, blockPrivate);
      if (!dest.ok) throw new Error(`redirected to ${target}: ${dest.reason ?? 'not allowed'}`);
    }
    const res = await fetch(target, {
      method,
      headers,
      body,
      signal: init.signal,
      redirect: 'manual',
      dispatcher: agentFor(blockPrivate),
    } as RequestInit);
    const next = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !next || res.status === 304) return res;
    if (hop >= MAX_HOPS) throw new Error(`more than ${MAX_HOPS} redirects`);
    const from = new URL(target);
    target = new URL(next, target).toString();
    if (new URL(target).origin !== from.origin) {
      delete headers.authorization;
      delete headers.Authorization;
    }
    if (res.status !== 307 && res.status !== 308) {
      method = 'GET'; // the usual rule for 301/302/303: the body is not sent again
      body = undefined;
    }
  }
}
