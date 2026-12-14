import { fmtLatency, type Json } from './views';

/** What a status code points at, from the code, how long the server took and what it said about itself. Nothing is guessed beyond that. */
export function statusMeaning(data: Json): string | null {
  const code = Number(data.status_code);
  if (!code || (code >= 200 && code < 400)) return null;
  const h = (data.response?.headers ?? {}) as Record<string, string>;
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const via = lower.via ?? lower.server;
  const who = via ? ` (answered by ${via})` : '';
  const waited = Number(data.ttfb_ms);
  const slow =
    waited >= 5000
      ? ` It took ${fmtLatency(waited)} to answer, so a timeout upstream is likely.`
      : '';
  const known: Record<number, string> = {
    400: 'The server rejected the request as malformed. Compare the request headers below with what it expects.',
    401: 'The server wants credentials and did not accept the ones sent. Check the token or login the check uses.',
    403: 'The server understood the request and refused it. An address allow-list, a firewall or a missing permission is the usual cause.',
    404: 'The server is reachable and answered, but nothing exists at this address. The path is wrong or the page was removed; the network is not the problem.',
    405: 'The address exists, but not for this method. Try another method.',
    407: 'A proxy on the way wants credentials before it forwards the request. The agent’s proxy settings need a user or a bypass for this host.',
    408: 'The server gave up waiting for the request to arrive.',
    410: 'The page was removed on purpose.',
    421: 'The connection reached a server that does not host this name (a mismatched virtual host or connection reuse).',
    429: 'The server is rate-limiting the agent. Lower the check’s frequency or ask for an allowance.',
    500: 'The server hit an error of its own. Look at the response body below for its message.',
    502: `A gateway or proxy${who} could not get a valid answer from the server behind it.${slow}`,
    503: `The server${who} is not taking requests right now: overloaded, restarting or in maintenance.`,
    504: `A gateway or proxy${who} waited for the server behind it and gave up.${slow}`,
  };
  return (
    known[code] ??
    (code >= 500
      ? `The server${who} reported an error of its own (${code}).`
      : `The server answered with ${code}.`)
  );
}

/** What a stop at each stage usually means, so "timed out" comes with where to look. */
export function phaseMeaning(phase: string, viaProxy: boolean): string | null {
  const known: Record<string, string> = {
    dns: viaProxy
      ? 'The name of the proxy itself could not be resolved from the agent: check the agent’s DNS, or use the proxy’s address.'
      : 'The name did not resolve from the agent: a DNS server that is down or unreachable, a name that does not exist, or a split-horizon name the agent’s resolver does not know.',
    connect: viaProxy
      ? 'The agent could not reach the proxy: it is down, its address or port is wrong, or a firewall between the agent and the proxy drops the traffic. A refusal means nothing listens there; a timeout means packets are being dropped on the way.'
      : 'No connection was made to the server: a timeout usually means a firewall or routing is dropping the traffic; a refusal means the host is up but nothing listens on that port. The Network tab shows where the path stops.',
    tunnel:
      'The proxy took the request but could not, or would not, open a connection to the server: it cannot reach the destination (its own DNS, routing or firewall), or its policy does not allow this site. The server was not contacted by the agent at all.',
    tls: 'The connection was made but the secure handshake did not finish: an inspecting proxy or firewall in the way, a server that does not speak TLS on this port, an unsupported TLS version, or a certificate the agent does not trust.',
    send: 'The connection was made but the request could not be sent: the connection was cut straight away, often by a firewall or a load balancer that rejects the client.',
    wait: 'The server accepted the connection and the request, then sent nothing back: the application behind it is hung, overloaded, or waiting on something of its own (a database, another service). The network up to this point worked.',
    download:
      'The server started to answer and the answer broke off: the application or a proxy cut the connection mid-way, or the body is larger or slower than the timeout allows.',
    reply:
      'The question was sent and no answer came back in time: the service is down or busy, a firewall drops the traffic on the way there or back, or the message is not one the service answers.',
    login:
      'The server answered and turned the sign-in down: a wrong user or password, a login method the check does not support, a database that does not exist, or a rule on the server that does not allow this user from the agent’s address.',
    query:
      'The sign-in worked and the query did not: the query itself is wrong, the user may not run it, or the database failed while running it. The network and the server are reachable.',
  };
  return known[phase] ?? null;
}
