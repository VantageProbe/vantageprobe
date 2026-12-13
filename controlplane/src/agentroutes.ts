/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyRequest } from 'fastify';
import { newToken, sha256 } from './auth';
import * as P from './pages';
import type { AgentListRow } from './pages.agents';
import { AGENT_NAME_RE, freeName, nameFromHost, renameAgent } from './agentnames';
import type { Input } from './views';
import { isUuid } from './checkform';
import { locate, placeFromText } from './regions';
import { mapAgents, mapPage } from './mappage';
import type { CheckRow } from './dbtypes';
import { loadMesh, meshPage } from './meshpage';
import { agentsNeeds, agentWarnings, parseHealth } from './agenthealth';
import { VERSION } from './metrics';
import type { UiKit } from './uikit';
import { param, queryText } from './input';
import { viewFrom } from './agentlist';

/**
 * A place from the agent forms: the one location field (a city, or coordinates). null when nothing was given; a string is what is wrong.
 * The older separate city, latitude, longitude and label fields still work for scripts that send them.
 */
export function placeFromForm(
  b: Input,
): { lat: number; lon: number; label: string } | string | null {
  const site = String(b.site ?? '');
  const typed = String(b.location ?? '').trim();
  if (typed) {
    const p = placeFromText(typed, site);
    return typeof p === 'string' ? p : { lat: p.lat, lon: p.lon, label: p.label };
  }
  const latS = String(b.lat ?? '').trim(),
    lonS = String(b.lon ?? '').trim(),
    city = String(b.city ?? '').trim();
  if (latS || lonS) {
    const p = placeFromText(`${latS} ${lonS}`, site);
    return typeof p === 'string'
      ? 'Latitude is from -90 to 90 and longitude from -180 to 180, both as numbers.'
      : p.from === 'coordinates'
        ? {
            lat: p.lat,
            lon: p.lon,
            label:
              String(b.label ?? '')
                .trim()
                .slice(0, 80) || p.label,
          }
        : null;
  }
  if (!city) return null;
  const p = placeFromText(city, site);
  return typeof p === 'string'
    ? p
    : {
        lat: p.lat,
        lon: p.lon,
        label:
          String(b.label ?? '')
            .trim()
            .slice(0, 80) || p.label,
      };
}

export function registerAgentRoutes(k: UiKit): void {
  const { ui, db, page, U, baseUrl, cfg } = k;
  // ---------- agents ----------
  const agentRows = async (req: FastifyRequest, only?: string): Promise<AgentListRow[]> => {
    const rows = (
      await db.query<Omit<AgentListRow, 'warnings'>>(
        `SELECT id, name, site, enabled, version, hostname, browser, extract(epoch from now() - last_seen) AS age,
      (enabled AND last_seen > now() - interval '90 seconds') AS online, provider, region, lat, lon, location_label, location_source, health, sysinfo, sysinfo_at, echo_port, COALESCE(NULLIF(echo_address, ''), seen_ip) AS echo_host FROM agents WHERE org_id = $1 AND NOT system AND ($2::uuid IS NULL OR id = $2::uuid) ORDER BY name`,
        [U(req).orgId, only ?? null],
      )
    ).rows;
    const needs = await agentsNeeds(db, U(req).orgId, rows);
    // what needs attention on each agent that is running; one that is off or gone has its own state
    return rows.map((a) => ({
      ...a,
      warnings: a.enabled
        ? agentWarnings({
            health: parseHealth(a.health),
            version: a.version,
            controlVersion: VERSION,
            needs: needs.get(a.id)!.types,
            browserWanted: needs.get(a.id)!.browserWanted,
            browserRuns: !!a.browser,
            browserBusy: needs.get(a.id)!.busy,
          })
        : [],
    }));
  };

  // the details of one agent's row, fetched when the row is opened
  ui.get('/agents/:id/panel', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send('Not found');
    const [agent] = await agentRows(req, id);
    if (!agent) return reply.code(404).send('Not found');
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'private, no-store')
      .send(P.agentPanel(U(req), agent).s);
  });
  ui.get('/agents', async (req, reply) =>
    page(
      reply,
      P.agentsPage(
        U(req),
        await agentRows(req),
        undefined,
        viewFrom((name) => queryText(req, name)),
      ),
    ),
  );

  ui.post('/agents', async (req, reply) => {
    const b = req.body as Input;
    const typed = String(b.name ?? '').trim();
    if (typed && !AGENT_NAME_RE.test(typed))
      return page(
        reply.code(400),
        P.agentsPage(
          U(req),
          await agentRows(req),
          'Agent name may contain letters, digits, dot, dash and underscore.',
        ),
      );
    const where = placeFromForm(b);
    if (typeof where === 'string')
      return page(reply.code(400), P.agentsPage(U(req), await agentRows(req), where));
    const auto = !typed;
    const name =
      typed ||
      `pending-${newToken()
        .slice(4, 10)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, 'x')}`; // until the agent says what its server is called
    const token = newToken();
    try {
      await db.query(
        `INSERT INTO agents (name, site, token_hash, org_id, name_auto, lat, lon, location_label, location_source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          name,
          String(b.site ?? '')
            .trim()
            .slice(0, 100),
          sha256(token),
          U(req).orgId,
          auto,
          where?.lat ?? null,
          where?.lon ?? null,
          where?.label ?? null,
          where ? 'manual' : null,
        ],
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return page(
          reply.code(400),
          P.agentsPage(U(req), await agentRows(req), `An agent named "${name}" already exists.`),
        );
      throw e;
    }
    return page(
      reply,
      P.agentTokenPage(U(req), {
        name,
        token,
        baseUrl: baseUrl(req),
        rotated: false,
        auto,
        releaseBase: cfg.releaseBase,
      }),
    );
  });

  // Name and site are the person's to choose; a blank name means "the server's name" (from what the
  // agent last reported).
  ui.post('/agents/:id/edit', async (req, reply) => {
    const id = param(req, 'id');
    const b = req.body as Input;
    if (!isUuid(id)) return reply.code(404).send('Agent not found');
    const cur = (
      await db.query('SELECT name, site, hostname FROM agents WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ])
    ).rows[0];
    if (!cur) return reply.code(404).send('Agent not found');
    let name = String(b.name ?? '').trim();
    const site = String(b.site ?? '')
      .trim()
      .slice(0, 100);
    if (!name) {
      if (!cur.hostname)
        return page(
          reply.code(400),
          P.agentsPage(
            U(req),
            await agentRows(req),
            'This agent has not reported its server name yet. Type a name, or try again once it is online.',
          ),
        );
      name = await freeName(db, nameFromHost(cur.hostname), id);
    }
    if (!AGENT_NAME_RE.test(name))
      return page(
        reply.code(400),
        P.agentsPage(
          U(req),
          await agentRows(req),
          'Agent name may contain letters, digits, dot, dash and underscore.',
        ),
      );
    if (
      (
        await db.query('SELECT 1 FROM agents WHERE lower(name) = lower($1) AND id <> $2', [
          name,
          id,
        ])
      ).rowCount
    )
      return page(
        reply.code(400),
        P.agentsPage(U(req), await agentRows(req), `An agent named "${name}" already exists.`),
      );
    await renameAgent(db, U(req).orgId, id, name, site);
    return reply.redirect('/agents');
  });

  ui.post('/agents/:id/toggle', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('UPDATE agents SET enabled = NOT enabled WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ]);
    return reply.redirect('/agents');
  });

  ui.post('/agents/:id/rotate', async (req, reply) => {
    const id = param(req, 'id');
    if (!isUuid(id)) return reply.code(404).send('Agent not found');
    const token = newToken();
    const r = await db.query(
      'UPDATE agents SET token_hash = $2 WHERE id = $1 AND org_id = $3 RETURNING name',
      [id, sha256(token), U(req).orgId],
    );
    if (!r.rows[0]) return reply.code(404).send('Agent not found');
    return page(
      reply,
      P.agentTokenPage(U(req), {
        name: r.rows[0].name,
        token,
        baseUrl: baseUrl(req),
        rotated: true,
        releaseBase: cfg.releaseBase,
      }),
    );
  });

  ui.post('/agents/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM agents WHERE id = $1 AND org_id = $2', [id, U(req).orgId]);
    return reply.redirect('/agents');
  });

  // Where an agent is: a city from the list, or coordinates; or back to what the agent reports
  // about itself.
  ui.post('/agents/:id/location', async (req, reply) => {
    const id = param(req, 'id');
    const b = req.body as Input;
    if (!isUuid(id)) return reply.code(404).send('Agent not found');
    const cur = (
      await db.query('SELECT provider, region, site FROM agents WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ])
    ).rows[0];
    if (!cur) return reply.code(404).send('Agent not found');
    const fail = async (m: string) =>
      page(reply.code(400), P.agentsPage(U(req), await agentRows(req), m));
    if (b.reset) {
      // forget the choice: what the agent reports (its cloud region) applies again, or no place
      // until it reports one
      const known = locate(cur.provider, cur.region);
      await db.query(
        'UPDATE agents SET lat = $2, lon = $3, location_label = $4, location_source = $5 WHERE id = $1',
        [
          id,
          known?.lat ?? null,
          known?.lon ?? null,
          known?.city ?? null,
          known ? 'detected' : null,
        ],
      );
      return reply.redirect('/agents');
    }
    const place = placeFromForm({ ...b, site: cur.site ?? '' });
    if (place === null) return fail('Type a city, or coordinates like 50.11, 8.68.');
    if (typeof place === 'string') return fail(place);
    await db.query(
      `UPDATE agents SET lat = $2, lon = $3, location_label = $4, location_source = 'manual' WHERE id = $1`,
      [id, place.lat, place.lon, place.label],
    );
    return reply.redirect('/agents');
  });

  ui.get('/map', async (req, reply) => {
    const checkId = String((req.query as Input).check ?? '');
    const check = isUuid(checkId)
      ? ((
          await db.query<Pick<CheckRow, 'id' | 'name'>>(
            'SELECT id, name FROM checks WHERE id = $1 AND org_id = $2',
            [checkId, U(req).orgId],
          )
        ).rows[0] ?? null)
      : null;
    const agents = await mapAgents(db, U(req).orgId, check?.id ?? null);
    const checks = (
      await db.query<Pick<CheckRow, 'id' | 'name'>>(
        'SELECT id, name FROM checks WHERE org_id = $1 AND enabled ORDER BY name',
        [U(req).orgId],
      )
    ).rows;
    return page(reply, mapPage(U(req), { agents, checks, check }));
  });

  ui.get('/mesh', async (req, reply) => {
    const q = req.query as Input;
    const id = String(q.check ?? '');
    return page(
      reply,
      meshPage(U(req), {
        mesh: await loadMesh(db, U(req).orgId, isUuid(id) ? id : null),
        metric: q.metric === 'loss' ? 'loss' : 'rtt',
        view: q.view === 'map' ? 'map' : 'matrix',
        dir: q.dir === 'each' ? 'each' : 'worst',
      }),
    );
  });
}
