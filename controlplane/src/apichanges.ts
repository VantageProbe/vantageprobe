import { recordChange, impactOf, ChangeError, type ChangeIn } from './changes';
import type { Input } from './views';
import type { ApiKit } from './apicommon';
import { networkIncidents } from './insights';
import { explainIncident, incidentHref } from './rootcause';
import { gateOptions, releaseGate } from './releasegate';

export function registerApiChanges(kit: ApiKit): void {
  const { api, db, org } = kit;
  // ---- changes: deploys, config changes and incidents ----
  api.post('/changes', async (req, reply) => {
    try {
      return reply.code(201).send({
        id: await recordChange(
          db,
          org(req),
          (req.body ?? {}) as ChangeIn,
          `token:${req.apiToken!.name}`,
          'api',
        ),
      });
    } catch (e) {
      if (e instanceof ChangeError) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });
  api.get('/changes', async (req) => {
    const q = req.query as Input;
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
    const rows = (
      await db.query(
        `SELECT e.id, e.ts, e.kind, e.title, e.detail, e.url, e.tag, e.group_name AS "group", c.slug AS check, e.created_by, e.source FROM change_events e LEFT JOIN checks c ON c.id = e.check_id WHERE e.org_id = $1 ORDER BY e.ts DESC LIMIT $2`,
        [org(req), limit],
      )
    ).rows;
    if (q.impact !== '1') return { changes: rows };
    return {
      changes: await Promise.all(
        rows.map(async (r) => ({ ...r, impact: await impactOf(db, org(req), r) })),
      ),
    };
  });
  // ---- release gate: did the change make any check worse? ----
  api.get('/changes/:id/gate', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).send({ error: 'No such change.' });
    const g = await releaseGate(db, org(req), id, gateOptions(req.query as Input));
    if (!g) return reply.code(404).send({ error: 'No such change.' });
    return g;
  });
  // ---- incidents, each with the cause the evidence points at ----
  api.get('/incidents', async (req) => {
    const q = req.query as Input;
    const h = Number(q.hours);
    const hours = [6, 24, 72, 168].includes(h) ? h : 24;
    const list = (await networkIncidents(db, org(req), hours)).slice(0, 50);
    const base = kit.cfg.publicUrl ?? '';
    return {
      incidents: await Promise.all(
        list.map(async (i, n) => {
          const why = n < 20 ? await explainIncident(db, org(req), i).catch(() => null) : null;
          return {
            check: i.check,
            check_id: i.checkId,
            start: i.start,
            end: i.end,
            ongoing: i.end === null,
            scope: i.scope,
            sites: i.sites,
            vantage_points: i.total,
            failed_runs: i.failedRuns,
            summary: i.summary,
            link: `${base}${incidentHref(i)}`,
            why: why && {
              verdict: why.verdict,
              reason: why.reason,
              confidence: why.confidence,
              causes: why.causes.map((c) => ({
                cause: c.id,
                title: c.title,
                for: c.for.map((e) => e.text),
                against: c.against.map((e) => e.text),
              })),
            },
          };
        }),
      ),
    };
  });
}
