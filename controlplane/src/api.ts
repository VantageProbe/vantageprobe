import { RateLimiter, limited } from './ratelimit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sha256 } from './auth';
import { setScopeOrg } from './db';
import { registerApiAudit, registerAuditApi } from './audit';
import type { Deps } from './ingest';
import { RepoError } from './testrepo';
import { FormError } from './ui';
import { API_ROUTES, TOKEN_PREFIX, isUuid, type ApiKit } from './apicommon';
import { registerApiChecks } from './apichecks';
import { registerApiOperations } from './apiops';
import { registerApiVariables } from './apivariables';
import { registerApiEndpoints } from './apiendpoints';
import { registerApiSlos } from './apislos';
import { registerApiChanges } from './apichanges';
import { registerApiAgents } from './apiagents';

export { API_ROUTES, TOKEN_PREFIX };

export function registerOrgApi(app: FastifyInstance, deps: Deps): void {
  const { db, cfg } = deps;
  app.register(
    async (api) => {
      api.addHook('onRoute', (r) => {
        for (const m of [r.method].flat())
          if (m !== 'HEAD' && m !== 'OPTIONS') API_ROUTES.add(`${m} ${r.url}`);
      });
      api.setErrorHandler((error: unknown, _req, reply) => {
        const err = error as Error & { statusCode?: number };
        if (err instanceof FormError || err instanceof RepoError)
          return reply.code(400).send({ error: err.message });
        const status = err.statusCode ?? 500;
        if (status >= 500) console.error(err);
        return reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message });
      });

      const apiLimit = new RateLimiter(cfg.apiRatePerMin),
        badTokens = new RateLimiter(cfg.apiRatePerMin > 0 ? 30 : 0); // wrong tokens: 30 a minute per address
      api.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
        const h = req.headers.authorization;
        const token = h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
        if (!token.startsWith(TOKEN_PREFIX))
          return reply
            .code(401)
            .send({ error: 'missing or invalid API token (send Authorization: Bearer cs_...)' });
        const { rows } = await db.query(
          `SELECT t.id, t.name, t.role, t.org_id, o.slug AS org_slug, o.name AS org_name, t.last_used FROM api_tokens t JOIN orgs o ON o.id = t.org_id WHERE t.token_hash = $1`,
          [sha256(token)],
        );
        if (!rows[0]) {
          if (limited(badTokens, `bad:${req.ip}`, reply)) return reply;
          return reply.code(401).send({ error: 'missing or invalid API token' });
        }
        if (limited(apiLimit, `api:${rows[0].id}`, reply)) return reply;
        req.apiToken = rows[0];
        setScopeOrg(rows[0].org_id);
        if (!rows[0].last_used || Date.now() - new Date(rows[0].last_used).getTime() > 60_000)
          await db.query('UPDATE api_tokens SET last_used = now() WHERE id = $1', [rows[0].id]);
        if (req.method !== 'GET' && rows[0].role !== 'admin')
          return reply.code(403).send({ error: 'this token is read-only' });
      });
      registerApiAudit(api, db); // every change made with a token, with what it looked like before and after
      registerAuditApi(api, db);

      const org = (req: FastifyRequest) => req.apiToken!.org_id;
      const loadCheck = async (req: FastifyRequest, id: string) =>
        isUuid(id)
          ? (
              await db.query(
                'SELECT c.*, (SELECT e.name FROM environments e WHERE e.id = c.environment_id) AS environment_name FROM checks c WHERE c.id = $1 AND c.org_id = $2',
                [id, org(req)],
              )
            ).rows[0]
          : undefined;
      const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

      const kit: ApiKit = { api, db, cfg, deps, org, loadCheck, notFound };
      registerApiChecks(kit);
      registerApiOperations(kit);
      registerApiVariables(kit);
      registerApiEndpoints(kit);
      registerApiSlos(kit);
      registerApiChanges(kit);
      registerApiAgents(kit);
    },
    { prefix: '/api/v1/org' },
  );
}
