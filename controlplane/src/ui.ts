/* eslint-disable @typescript-eslint/no-explicit-any */
import { baseUrlFor } from './config';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import formbody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { registerAccount } from './account';
import { registerAudit, registerAuditPages } from './audit';
import { registerReports } from './reports';
import { registerSlos } from './slopage';
import { registerRoles } from './rolepages';
import { registerChannels } from './channelpages';
import { registerApiDocs } from './apipage';
import { registerBoards } from './boardpages';
import { registerBuilder } from './builder';
import { registerRecording } from './recording';
import { registerEndpointPages } from './endpointpages';
import { registerEndpointApps } from './endpointapps';
import { registerInsights } from './insights';
import { OutsideView } from './outside';
import { registerSnapshots } from './snapshots';
import { registerChanges } from './changes';
import { registerGatePage } from './pages.gate';
import { registerScimAdmin } from './scim';
import { evidenceFor } from './evidence';
import { authenticateUi, sameOrigin, type User } from './auth';
import type { Deps } from './ingest';
import { setScopeOrg, type Db } from './db';
import { hasNeed, needFor } from './permissions';
import { setAppName, setTraceTemplate, type Input } from './views';
import { missingPage } from './pages.kit';
import { registerOverviewRoutes } from './overviewroutes';
import { registerTestRoutes } from './testroutes';
import { registerCheckRoutes } from './checkroutes';
import { registerAgentRoutes } from './agentroutes';
import { registerRunRoutes } from './runroutes';
import { registerAlertRoutes } from './alertroutes';
import { registerMeasureAlerts } from './measurealertpages';
import { registerVariableRoutes } from './varroutes';
import { registerRumRoutes } from './rumroutes';
import { registerExplore } from './explorepage';
import { registerNetworks } from './networkpage';
import { registerMaintenanceRoutes } from './maintroutes';
import { registerPulse } from './pulse';
import { registerWorkflowRoutes } from './workflowroutes';
import { registerAiRoutes } from './airoutes';
import { registerServerSettings } from './serversettings';
import { registerCertificates } from './certstore';
import type { UiKit } from './uikit';
import { readAll, withTraceFallback } from './tracefallback';
import { composeReport, readCapped, traceViewerFile, viewer } from './reportviewer';
import fs from 'node:fs';

// The check form helpers moved to checkform.ts; they are re-exported here because other modules
// import them from './ui'.
export * from './checkform';
import { RESTRICTED_OK } from './checkform';

export function registerUi(app: FastifyInstance, deps: Deps): void {
  const { db, cfg } = deps;
  setAppName(process.env.APP_NAME ?? '');
  setTraceTemplate(process.env.TRACE_URL_TEMPLATE ?? '');

  app.register(async (ui) => {
    await fsp.mkdir(cfg.artifactDir, { recursive: true });
    await ui.register(formbody);

    ui.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
      const urlPath = req.url.split('?')[0];
      if (urlPath === '/favicon.ico') return; // browsers ask for it before anyone has signed in
      if (
        urlPath.startsWith('/status/') ||
        urlPath.startsWith('/assets/') ||
        urlPath.startsWith('/install/')
      )
        return; // public status pages, static assets and the endpoint installer scripts (nothing private: the token is passed as an argument, never stored in them)
      if (
        urlPath === '/login' ||
        urlPath === '/login/2fa' ||
        urlPath === '/logout' ||
        urlPath === '/forgot' ||
        urlPath.startsWith('/reset/')
      )
        return; // handled by the account routes (own checks)
      const user = await authenticateUi(cfg, db, req, reply);
      if (!user) return reply;
      req.user = user;
      setScopeOrg(user.orgId, user.groups ?? null); // from here on Postgres only shows this team's rows (and, for a limited member, only their groups)
      if (user.groups && !RESTRICTED_OK(urlPath, req.method))
        return reply
          .code(403)
          .send(
            'Your access is limited to some groups of checks. Ask a team admin if you need more.',
          );
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (!sameOrigin(req)) return reply.code(403).send('Cross-site request blocked.');
        if (
          urlPath.startsWith('/settings/orgs') ||
          /^\/settings\/users\/[^/]+\/(disable|superadmin)$/.test(urlPath)
        ) {
          if (!user.superadmin)
            return reply.code(403).send('Only a site administrator can do this.');
        }
      }
      // Evidence files belong to the org of the run they came from.
      if (urlPath.startsWith('/artifacts/')) {
        // The team check below reads the run from the first segment, so the path must mean what it
        // says: a "..", an encoded slash or a
        // backslash would let the file server resolve to another run after the check has passed for
        // this one.
        if (/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(urlPath) || /%2f|%5c|%00|\\/i.test(urlPath))
          return reply.code(404).send('Not found');
        const uid = decodeURIComponent(urlPath.slice('/artifacts/'.length).split('/')[0]);
        const ok = (
          await db.query('SELECT 1 FROM runs WHERE uid = $1 AND org_id = $2', [uid, user.orgId])
        ).rowCount;
        if (!ok) return reply.code(404).send('Not found');
      }
    });

    // A page that is not there, or not for this person, still looks like the app: the short message a
    // route sent becomes a page with the menu and a way on, for anyone opening it in a browser.
    ui.addHook('onSend', async (req, reply, payload) => {
      const code = reply.statusCode;
      if (!req.user || (code !== 404 && code !== 403) || req.method !== 'GET') return payload;
      if (!String(req.headers.accept ?? '').includes('text/html')) return payload;
      if (typeof payload !== 'string' || payload.length > 400 || /^\s*[<{[]/.test(payload))
        return payload;
      const type = String(reply.getHeader('content-type') ?? '');
      if (type && !type.startsWith('text/plain')) return payload;
      reply.header('content-type', 'text/html; charset=utf-8');
      return missingPage(req.user, code, payload);
    });

    // What the signed-in person's role allows, decided once for every page and action (after the
    // body is read, so a bulk action can be told
    // from the button that started it). Nothing here widens access: a route the table does not know
    // needs a full admin.
    ui.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
      if (!req.user) return; // public pages and the sign-in routes
      const need = needFor(req.method, req.url.split('?')[0], (req.body ?? {}) as Input);
      if (hasNeed(req.user, need)) return;
      return reply
        .code(403)
        .send(
          need === '*'
            ? 'Only an admin can do this.'
            : `Your role does not include this (${need}). Ask a team admin to change your role.`,
        );
    });

    // Evidence, either from the folder or from an object store: same URLs, same team check (the hook
    // above), streamed through here with Range support so videos seek. Text evidence is stored
    // compressed and unpacked on the way out (see evidence.ts).
    // The Playwright report and its trace viewer are the copy this server ships, with only the report's data taken from the run (see
    // reportviewer.ts). Anything else from a run, and a report this server cannot recognise, is served as a file under a sandbox.
    const PINNED = "frame-ancestors 'self'";
    const MIME: Record<string, string> = {
      html: 'text/html; charset=utf-8',
      js: 'text/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8',
      svg: 'image/svg+xml',
      png: 'image/png',
      json: 'application/json',
      webmanifest: 'application/manifest+json',
      ttf: 'font/ttf',
      woff2: 'font/woff2',
      wasm: 'application/wasm',
    };
    ui.get('/artifacts/*', async (req, reply) => {
      const rest = decodeURIComponent((req.params as { '*': string })['*']);
      const [uid, ...parts] = rest.split('/');
      const rel = parts.join('/');
      const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const v = uid && !uid.startsWith('.') ? viewer() : null;
      if (v && /^html\/trace(\/.*)?$/.test(rel)) {
        const f = traceViewerFile(v, rel.slice('html/trace'.length).replace(/^\//, ''));
        if (!f) return reply.code(404).send('Not found');
        const ext = path.extname(f).slice(1);
        reply
          .header('content-security-policy', PINNED)
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'private, max-age=3600')
          .type(MIME[ext] ?? 'application/octet-stream');
        if (ext === 'html' && path.basename(f) === 'index.html')
          return reply.send(withTraceFallback(fs.readFileSync(f, 'utf8')));
        return reply.send(fs.createReadStream(f));
      }
      if (v && /^html\/?(index\.html)?$/.test(rel)) {
        const raw = await evidenceFor(cfg).open(uid, 'html/index.html');
        if (raw?.status === 200) {
          const file = await readCapped(raw.body);
          const page = file === null ? null : composeReport(v, file);
          if (page)
            return reply
              .code(200)
              .header('content-security-policy', PINNED)
              .header('x-content-type-options', 'nosniff')
              .header('cache-control', 'private, no-cache')
              .type('text/html; charset=utf-8')
              .send(page);
        } else raw?.body.resume?.();
      }
      const o =
        uid && parts.length && !uid.startsWith('.')
          ? await evidenceFor(cfg).open(uid, rel, range)
          : null;
      if (!o) return reply.code(404).send('Not found');
      for (const [k, val] of Object.entries(o.headers))
        if (k.toLowerCase() !== 'content-security-policy') reply.header(k, val);
      reply.header('x-content-type-options', 'nosniff');
      // A trace viewer served from the run (this server has none of its own) needs a service worker, which a browser allows only over HTTPS
      // (or on localhost). Elsewhere it is a blank page, so it is given a few lines that say so and offer the trace to download instead.
      if (o.status === 200 && /^html\/trace\/index\.html$/.test(rel)) {
        const page = await readAll(o.body);
        reply
          .header('cache-control', 'no-store')
          .removeHeader('content-length')
          .removeHeader('content-encoding');
        return reply.code(200).type('text/html; charset=utf-8').send(withTraceFallback(page));
      }
      return reply.code(o.status).send(o.body);
    });
    // The chart and waterfall scripts (served to signed-in users only, like every page).
    await ui.register(fastifyStatic, {
      root: path.resolve(__dirname, '..', '..', 'public'),
      prefix: '/assets/',
      decorateReply: false,
      index: false,
      list: false,
      dotfiles: 'deny',
      maxAge: '1h',
    });

    const page = (reply: FastifyReply, body: string) =>
      reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(body);
    const U = (req: FastifyRequest): User => req.user!;
    // Every query below only ever sees the active org's rows. The id comes from our own orgs table
    // (a uuid), never from the request.
    const runsOf = (req: FastifyRequest) =>
      `(SELECT * FROM runs WHERE org_id = '${U(req).orgId}'::uuid)`;
    registerAccount(ui, db, cfg, page, deps.mail);
    registerAudit(ui, db);
    registerReports(ui, db, cfg, page, deps);
    registerSlos(ui, db, page);
    registerRoles(ui, db, page);
    registerChannels(ui, db, page, deps);
    registerApiDocs(ui, cfg, page);
    registerBoards(ui, db, page);
    registerBuilder(ui, cfg, page, db);
    registerRecording(ui, db, page);
    registerEndpointPages(ui, db, cfg, page);
    registerEndpointApps(ui, db, page);
    registerInsights(ui, db, page, deps.outside ?? new OutsideView(cfg.outsideData === 'ripestat'));
    registerSnapshots(ui, db, cfg, page);
    registerChanges(ui, db, page);
    registerGatePage(ui, db, page);
    registerScimAdmin(ui, db, page);
    registerAuditPages(ui, db);
    const baseUrl = (req: FastifyRequest) => baseUrlFor(cfg, req);

    const history = (org: string, n = 48) => recentRunsByCheck(db, org, n);
    // the last 24 hours as 48 half-hour slots for every check, oldest first: what the "24 h" figure beside it counts
    const history24 = async (org: string) => {
      const { rows } = await db.query(
        `SELECT check_id, 47 - floor(extract(epoch from now() - ts) / 1800)::int AS slot, count(*)::int AS runs,
                count(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM runs WHERE org_id = $1 AND ts > now() - interval '24 hours' AND NOT maintenance AND NOT manual GROUP BY 1, 2`,
        [org],
      );
      const m: Record<string, { runs: number; failed: number }[]> = {};
      for (const r of rows) {
        if (!m[r.check_id])
          m[r.check_id] = Array.from({ length: 48 }, () => ({ runs: 0, failed: 0 }));
        const slots = m[r.check_id];
        if (r.slot >= 0 && r.slot < 48) slots[r.slot] = { runs: r.runs, failed: r.failed };
      }
      return m;
    };
    const kit: UiKit = { ui, deps, db, cfg, page, U, runsOf, baseUrl, history, history24 };
    registerOverviewRoutes(kit);
    registerTestRoutes(kit);
    registerCheckRoutes(kit);
    registerAgentRoutes(kit);
    registerRunRoutes(kit);
    registerAlertRoutes(kit);
    registerMeasureAlerts(kit);
    registerVariableRoutes(kit);
    registerRumRoutes(kit);
    registerExplore(kit);
    registerNetworks(kit);
    registerMaintenanceRoutes(kit);
    registerWorkflowRoutes(kit);
    registerAiRoutes(kit);
    registerServerSettings(kit);
    registerCertificates(kit);
    registerPulse(kit);
  });
}

/** The newest n runs of every check in the team, oldest first: the strip beside each check. */
export async function recentRunsByCheck(
  db: Db,
  org: string,
  n = 48,
): Promise<Record<string, { status: string; duration_ms: number | null }[]>> {
  const { rows } = await db.query<{ check_id: string; status: string; duration_ms: number | null }>(
    // the newest n per check off the (check_id, ts) index, rather than numbering every run the team has
    `SELECT c.id AS check_id, x.status, x.duration_ms FROM checks c
       CROSS JOIN LATERAL (SELECT status, duration_ms, ts FROM runs r WHERE r.check_id = c.id ORDER BY r.ts DESC LIMIT $1) x
      WHERE c.org_id = $2 ORDER BY c.id, x.ts`,
    [n, org],
  );
  const m: Record<string, { status: string; duration_ms: number | null }[]> = {};
  for (const r of rows) {
    m[r.check_id] ??= [];
    m[r.check_id].push({ status: r.status, duration_ms: r.duration_ms });
  }
  return m;
}
