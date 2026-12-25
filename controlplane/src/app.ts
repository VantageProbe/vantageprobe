import { registerRum } from './rum';
import net from 'node:net';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { registerAgentApi } from './agentApi';
import { registerAgentChannel } from './agentchannel';
import { registerEndpointApi } from './endpoints';
import { registerPublicSnapshots } from './snapshots';
import { registerPublicSubscribe } from './subscribe';
import { registerOidc } from './oidc';
import { registerScim } from './scim';
import { setSubscribeEnabled } from './statuspage';
import { registerUi } from './ui';
import { registerOrgApi } from './api';
import { registerPublicStatus } from './statuspage';
import { metricsText } from './metrics';
import { scopeHook, setScopeOrg } from './db';
import { openApiSpec } from './openapi';
import { authenticateUi, safeEq } from './auth';
import { missingPage } from './pages.kit';
import { registerHeartbeats } from './heartbeat';
import { registerInboxes } from './inbox';
import { rewriteUrl, startDomainRefresh } from './customdomains';
import { bindDomainRefresh } from './statuspage';
import type { Deps } from './ingest';
import { RateLimiter, limited } from './ratelimit';
import { countResponse, readiness, selfMetrics, runtime } from './status';

/**
 * Who may say, with X-Forwarded-For, which client a request came from. `true` trusts every peer, so any
 * client could pick the address the rate limits and the audit log see; the default trusts only peers on
 * a private network (a reverse proxy or load balancer beside the control plane).
 */
export function trustedProxies(setting: string): boolean | string[] {
  const v = setting.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  return setting
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * A test for "is this peer one of the proxies we believe", from the same setting Fastify gets. Fastify's own trust logic runs after the URL
 * has been rewritten, so the status-page host mapping needs this to decide whether it may read X-Forwarded-Host.
 */
export function peerTrusted(setting: string): (addr: string | undefined) => boolean {
  const t = trustedProxies(setting);
  if (t === true) return () => true;
  if (t === false) return () => false;
  const list = new net.BlockList();
  const names: Record<string, string[]> = {
    loopback: ['127.0.0.0/8', '::1/128'],
    linklocal: ['169.254.0.0/16', 'fe80::/10'],
    uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
  };
  for (const entry of t.flatMap((e) => names[e.toLowerCase()] ?? [e])) {
    const [ip, bits] = entry.split('/');
    const v6 = net.isIPv6(ip);
    if (!net.isIP(ip)) continue;
    if (bits === undefined) list.addAddress(ip, v6 ? 'ipv6' : 'ipv4');
    else list.addSubnet(ip, Number(bits), v6 ? 'ipv6' : 'ipv4');
  }
  return (addr) => {
    if (!addr) return false;
    const a = addr.replace(/^::ffff:/i, '');
    return net.isIP(a) ? list.check(a, net.isIPv6(a) ? 'ipv6' : 'ipv4') : false;
  };
}

export function buildApp(deps: Deps, logger: boolean | object = false): FastifyInstance {
  const fromProxy = peerTrusted(deps.cfg.trustedProxies);
  const app = Fastify({
    logger,
    trustProxy: trustedProxies(deps.cfg.trustedProxies),
    rewriteUrl: (req) => rewriteUrl(req, fromProxy(req.socket?.remoteAddress)),
  });
  runtime.otlp = deps.otlp;
  // A server that stops lets go of everyone connected to it, so they go to another one: an answer given from now on closes its connection,
  // and one that falls idle is closed. What has no end of its own (an open page, an agent's channel or its wait for work) is ended by its owner.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    const idle = setInterval(() => app.server.closeIdleConnections(), 250);
    app.server.once('close', () => clearInterval(idle));
  });
  app.addHook('onSend', async (_req, reply) => {
    if (closing) reply.header('connection', 'close');
  });
  app.addHook('onClose', async () => {
    stopDomains();
  });
  const stopDomains = startDomainRefresh(deps.db);
  bindDomainRefresh(deps.db);
  app.addHook('onRequest', scopeHook); // every request gets its own team scope (see db.ts)
  // a route that chose its own value (public pages send `no-referrer`) keeps it; these are the
  // defaults for everything else
  const setDefault = (reply: FastifyReply, name: string, value: string) => {
    if (!reply.hasHeader(name)) reply.header(name, value);
  };
  app.addHook('onSend', async (req, reply) => {
    setDefault(reply, 'x-content-type-options', 'nosniff'); // a file is what its type says it is, never guessed into a script
    setDefault(reply, 'x-frame-options', 'SAMEORIGIN'); // no other site can frame a page and click for the person looking at it
    setDefault(reply, 'referrer-policy', 'same-origin'); // addresses carry run and check ids; they stay between this server's own pages
    setDefault(reply, 'permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    // Evidence comes from agents. Anything in it that a browser would run (a saved page, an SVG, a report from a different Playwright
    // version) is sandboxed so it cannot act as the signed-in person. The Playwright report and its trace viewer are served from the copy
    // this server ships (reportviewer.ts), which sets its own policy and is skipped here.
    if (req.url.startsWith('/artifacts/') && !reply.hasHeader('content-security-policy'))
      reply.header('content-security-policy', 'sandbox allow-scripts allow-popups allow-downloads');
  });
  app.get('/healthz', async () => ({ ok: true, rls: deps.db.rls })); // liveness: the process answers
  // Readiness: the database and the evidence store work. 503 when not, so a load balancer or
  // orchestrator stops sending traffic here.
  app.get('/readyz', async (_req, reply) => {
    const r = await readiness(deps.db, deps.cfg);
    return reply
      .code(r.ready ? 200 : 503)
      .header('cache-control', 'no-store')
      .send(r);
  });
  app.addHook('onResponse', async (req, reply) => {
    if (!req.url.startsWith('/healthz') && !req.url.startsWith('/readyz'))
      countResponse(reply.statusCode, reply.elapsedTime / 1000);
  });
  const publicLimit = new RateLimiter(deps.cfg.publicRatePerMin);
  app.addHook('onRequest', async (req, reply) => {
    if (
      req.method === 'GET' &&
      (req.url.startsWith('/status/') || req.url.startsWith('/snapshot/')) &&
      limited(publicLimit, `pub:${req.ip}`, reply)
    )
      return reply;
  });
  // Prometheus scrape of every team. Off unless METRICS_TOKEN is set; a team's own token works on
  // /api/v1/org/metrics.
  app.get('/metrics', async (req, reply) => {
    const h = req.headers.authorization;
    if (!deps.cfg.metricsToken) return reply.code(404).send('Not found');
    if (!h?.startsWith('Bearer ') || !safeEq(h.slice(7).trim(), deps.cfg.metricsToken))
      return reply.code(401).header('www-authenticate', 'Bearer').send('Unauthorized');
    return reply
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send((await metricsText(deps.db, null)) + (await selfMetrics(deps.db, deps.cfg)));
  });
  app.get('/api/v1/openapi.json', async (_req, reply) =>
    reply.header('access-control-allow-origin', '*').send(openApiSpec(deps.cfg.publicUrl)),
  );
  registerAgentApi(app, deps);
  registerAgentChannel(app, deps);
  registerEndpointApi(app, deps);
  registerPublicSnapshots(app, deps.db);
  registerPublicSubscribe(app, deps);
  app.register(async (hb) => {
    hb.addContentTypeParser('*', { parseAs: 'string' }, (_r, body, done) => done(null, body));
    registerHeartbeats(hb, deps);
  }); // a cron job may post any content type
  registerInboxes(app, deps);
  registerOidc(app, deps.db, deps.cfg, deps.oidcFetch);
  registerScim(app, deps.db);
  setSubscribeEnabled(!!deps.mail);
  registerOrgApi(app, deps);
  registerPublicStatus(app, deps.db, deps.cfg);
  registerRum(app, deps);
  registerUi(app, deps);
  // An address no route knows: a person in a browser gets the app's own page (after signing in), a
  // program gets the usual JSON.
  app.setNotFoundHandler(async (req, reply) => {
    const path = req.url.split('?')[0];
    const browser =
      req.method === 'GET' &&
      String(req.headers.accept ?? '').includes('text/html') &&
      !path.startsWith('/api/') &&
      !path.startsWith('/assets/');
    if (browser) {
      const user = await authenticateUi(deps.cfg, deps.db, req, reply);
      if (!user) return reply;
      setScopeOrg(user.orgId, user.groups ?? null);
      return reply
        .code(404)
        .type('text/html; charset=utf-8')
        .send(missingPage(user, 404, ''));
    }
    return reply.code(404).send({
      message: `Route ${req.method}:${path} not found`,
      error: 'Not Found',
      statusCode: 404,
    });
  });
  return app;
}
