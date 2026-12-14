import { registerRum } from './rum';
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

export function buildApp(deps: Deps, logger: boolean | object = false): FastifyInstance {
  const app = Fastify({ logger, trustProxy: true, rewriteUrl: (req) => rewriteUrl(req) });
  runtime.otlp = deps.otlp;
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
    // Evidence comes from agents. Anything in it that a browser would run (a saved page, an SVG) is
    // sandboxed so it cannot act as the
    // signed-in person. The Playwright report is the exception: it is a page of its own that loads
    // its data from its own folder, which
    // a sandbox forbids, and it comes from the agent's own test run.
    if (req.url.startsWith('/artifacts/') && !/^\/artifacts\/[^/]+\/html\//.test(req.url))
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
