import type { FastifyRequest } from 'fastify';
import { getRepo, orgTestsDir } from './testrepo';
import { agentsNeeds, agentWarnings, parseHealth } from './agenthealth';
import { VERSION } from './metrics';
import type { Input } from './views';
import type { ApiKit } from './apicommon';

export function registerApiAgents(kit: ApiKit): void {
  const { api, db, cfg, org } = kit;
  api.get('/agents', async (req) => {
    const rows = (
      await db.query(
        `SELECT id, name, site, enabled, version, browser, provider, region, location_label AS location, lat, lon, health, (enabled AND last_seen > now() - interval '90 seconds') AS online FROM agents WHERE org_id = $1 AND NOT system ORDER BY name`,
        [org(req)],
      )
    ).rows;
    const needs = await agentsNeeds(db, org(req), rows);
    return {
      agents: rows.map(({ health, ...a }) => ({
        ...a,
        health: parseHealth(health),
        warnings: a.enabled
          ? agentWarnings({
              health: parseHealth(health),
              version: a.version,
              controlVersion: VERSION,
              needs: needs.get(a.id)!.types,
              browserWanted: needs.get(a.id)!.browserWanted,
              browserRuns: !!a.browser,
              browserBusy: needs.get(a.id)!.busy,
            }).map((w) => w.text)
          : [],
      })),
    };
  });

  // Deploy Playwright code from CI: write files, then deploy (a commit that agents pull).
  const repo = (req: FastifyRequest) => getRepo(orgTestsDir(cfg.testsDir, req.apiToken!.org_slug));
  api.get('/tests/files', async (req) => ({ files: await (await repo(req)).files() }));
  api.put('/tests/file', async (req, reply) => {
    const b = req.body as Input;
    if (typeof b?.path !== 'string' || typeof b?.content !== 'string')
      return reply.code(400).send({ error: 'send {"path": "x.spec.ts", "content": "..."}' });
    await (await repo(req)).write(b.path, b.content);
    return { saved: b.path, deployed: false };
  });
  api.post('/tests/deploy', async (req) => {
    const r = await (
      await repo(req)
    ).deploy(
      String((req.body as Input)?.message ?? 'Deploy from API'),
      `token:${req.apiToken!.name}`,
      cfg.testsRemote,
    );
    return { changed: r.changed, commit: r.commit, pushed: r.pushed };
  });
}
