import dns from 'node:dns/promises';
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

export function classify(address: string): 'link-local' | 'unspecified' | 'private' | 'public' {
  let ip = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip); // an IPv4 address written as IPv6
  if (mapped) ip = mapped[1];
  if (net.isIPv4(ip)) {
    const [a, b] = v4(ip);
    if (a === 0) return 'unspecified';
    if (a === 169 && b === 254) return 'link-local';
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
      return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'private'; // carrier-grade NAT
    return 'public';
  }
  if (net.isIPv6(ip)) {
    if (ip === '::') return 'unspecified';
    if (/^fe[89ab]/.test(ip) || ip === 'fd00:ec2::254') return 'link-local';
    if (ip === '::1' || /^f[cd]/.test(ip)) return 'private';
    return 'public';
  }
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
    const kind = classify(address);
    if (kind === 'link-local' || kind === 'unspecified')
      return {
        ok: false,
        reason: `${host} is ${kind === 'link-local' ? 'a link-local address, where cloud instances keep their credentials' : 'not a destination'}; alerts are not sent there`,
      };
    if (kind === 'private' && blockPrivate)
      return {
        ok: false,
        reason: `${host} is on a private network and WEBHOOK_BLOCK_PRIVATE is on`,
      };
  }
  return { ok: true };
}
