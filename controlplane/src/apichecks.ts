import { enqueueNow, runOptions, runProgress } from './dispatch';
import { anomalyLimit, baselineFor } from './baselines';
import { saveCheckDb } from './ui';
import { cloneVersion, listVersions, recordVersion, restoreVersion } from './versions';
import type { Input, Json } from './views';
import type { ApiKit } from './apicommon';
import { checkJsonToForm, withEnv, publicCheck } from './apicommon';
import { param } from './input';
import { trendSeries } from './storage';

export function registerApiChecks(kit: ApiKit): void {
  const { api, db, org, loadCheck, notFound } = kit;
  api.get('/checks/:id/trend', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const days = Number((req.query as Input).days ?? 90);
    if (!Number.isInteger(days) || days < 1 || days > 1825)
      return reply.code(400).send({ error: 'days must be 1..1825' });
    const rows = await trendSeries(db, c.id, days);
    return {
      check: c.slug,
      days,
      series: rows.map((r) => ({
        day: r.day,
        runs: r.runs,
        availability: r.runs ? Math.round((10000 * r.passed) / r.runs) / 100 : null,
        flaky_runs: r.flaky,
        avg_ms: r.avg_ms,
        p95_ms: r.p95_ms,
        max_ms: r.max_ms,
      })),
    };
  });

  // What is normal for this check on each agent (the baseline the "slower than usual" alert
  // rule compares with).
  api.get('/checks/:id/baseline', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const agents = (
      await db.query(
        `SELECT DISTINCT r.agent_uuid AS id, r.agent_id AS name FROM runs r WHERE r.check_id = $1 AND r.ts > now() - interval '14 days' AND r.agent_uuid IS NOT NULL`,
        [c.id],
      )
    ).rows;
    const out = [];
    for (const a of agents) {
      const b = await baselineFor(db, c.id, a.id);
      out.push({
        agent: a.name,
        baseline: b
          ? {
              median_ms: Math.round(b.median),
              mad_ms: Math.round(b.mad),
              runs: b.n,
              basis: b.basis,
              usual_limit_ms: Math.round(anomalyLimit(b, 4)),
            }
          : null,
      });
    }
    return { check: c.slug, agents: out };
  });

  api.get('/checks/:id/stats', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const w = String((req.query as Input).window ?? '24h');
    const hours = { '24h': 24, '7d': 168, '30d': 720 }[w];
    if (!hours) return reply.code(400).send({ error: 'window must be 24h, 7d or 30d' });
    const sql = (
      group: string,
    ) => `SELECT ${group ? "COALESCE(agent_site, '') AS site," : ''} count(*)::int AS runs, count(*) FILTER (WHERE status = 'passed')::int AS passed, count(*) FILTER (WHERE status = 'passed' AND retry > 0)::int AS flaky,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p95
        FROM runs WHERE check_id = $1 AND ts > now() - make_interval(hours => $2) AND NOT maintenance AND NOT manual ${group ? "GROUP BY COALESCE(agent_site, '') ORDER BY 1" : ''}`;
    const [all, sites] = await Promise.all([
      db.query(sql(''), [c.id, hours]),
      db.query(sql('site'), [c.id, hours]),
    ]);
    const shape = (r: Json) => ({
      runs: r.runs,
      flaky_runs: r.flaky,
      flaky_pct: r.runs ? Math.round((10000 * r.flaky) / r.runs) / 100 : null,
      availability: r.runs ? Math.round((10000 * r.passed) / r.runs) / 100 : null,
      p50_ms: r.p50 === null ? null : Math.round(r.p50),
      p95_ms: r.p95 === null ? null : Math.round(r.p95),
    });
    return {
      check: c.slug,
      window: w,
      overall: shape(all.rows[0]),
      by_site: Object.fromEntries(sites.rows.map((r) => [r.site, shape(r)])),
    };
  });

  api.get('/checks', async (req) => {
    const { rows } = await db.query(
      `WITH day AS (
         SELECT r.check_id, 100.0 * count(*) FILTER (WHERE r.status = 'passed') / NULLIF(count(*), 0) AS pct
           FROM runs r WHERE r.ts > now() - interval '24 hours' AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false AND r.org_id = $1 GROUP BY r.check_id)
       SELECT c.*, (SELECT e.name FROM environments e WHERE e.id = c.environment_id) AS environment_name, l.status AS last_status, l.ts AS last_ts, d.pct AS avail_24h
        FROM checks c LEFT JOIN day d ON d.check_id = c.id LEFT JOIN LATERAL (SELECT status, ts FROM runs r WHERE r.check_id = c.id AND NOT r.manual ORDER BY ts DESC LIMIT 1) l ON true WHERE c.org_id = $1 ORDER BY c.name`,
      [org(req)],
    );
    const tag = String((req.query as Input).tag ?? '').toLowerCase();
    return {
      checks: rows.filter((c) => !tag || (c.tags ?? []).includes(tag)).map((c) => publicCheck(c)),
    };
  });

  api.get('/checks/:id', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const [sites, agents] = await Promise.all([
      db.query('SELECT site, every_agent FROM check_sites WHERE check_id = $1 ORDER BY site', [
        c.id,
      ]),
      db.query(
        'SELECT a.id, a.name FROM check_agents ca JOIN agents a ON a.id = ca.agent_id WHERE ca.check_id = $1 ORDER BY a.name',
        [c.id],
      ),
    ]);
    return {
      ...publicCheck(c, true, (req.query as Input).format === 'source'),
      all_agents: c.all_agents,
      sites: sites.rows,
      agents: agents.rows,
    };
  });

  api.post('/checks', async (req, reply) => {
    const id = await saveCheckDb(
      db,
      null,
      await withEnv(db, org(req), checkJsonToForm(req.body), req.body),
      org(req),
    );
    await recordVersion(db, org(req), id, `token:${req.apiToken!.name}`);
    return reply.code(201).send({ id });
  });
  api.put('/checks/:id', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    await saveCheckDb(
      db,
      c.id,
      await withEnv(db, org(req), checkJsonToForm(req.body), req.body),
      org(req),
    );
    await recordVersion(db, org(req), c.id, `token:${req.apiToken!.name}`);
    return { id: c.id };
  });
  api.delete('/checks/:id', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    await db.query('DELETE FROM checks WHERE id = $1 AND org_id = $2', [c.id, org(req)]);
    return reply.code(204).send();
  });
  api.post('/checks/:id/enabled', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const on = (req.body as Input)?.enabled;
    if (typeof on !== 'boolean')
      return reply.code(400).send({ error: 'send {"enabled": true|false}' });
    await db.query('UPDATE checks SET enabled = $2, updated_at = now() WHERE id = $1', [c.id, on]);
    await recordVersion(db, org(req), c.id, `token:${req.apiToken!.name}`);
    return { id: c.id, enabled: on };
  });
  api.post('/checks/:id/run', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    // optional: { "agents": ["name or id", ...], "timeout_seconds": 300 } runs on those agents (assigned or not) with that limit
    const b = (req.body ?? {}) as { agents?: unknown; timeout_seconds?: unknown };
    const names = Array.isArray(b.agents) ? b.agents.map(String) : [];
    const opts = await runOptions(db, org(req), names, b.timeout_seconds);
    if (names.length && !opts.agents?.length)
      return reply
        .code(400)
        .send({ error: 'none of those agents is an enabled agent of this team' });
    const runs = await enqueueNow(
      db,
      'c.id = $1 AND c.org_id = $2',
      [c.id, org(req)],
      `token:${req.apiToken!.name}`,
      opts,
    );
    return reply.code(202).send({
      queued: runs.length > 0,
      runs: runs.map((r) => ({ job: r.job_id, agent: r.agent, state: r.state })),
    });
  });
  api.get('/checks/:id/run-status', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const ids = String((req.query as Input).jobs ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n))
      .slice(0, 200);
    return {
      runs: (await runProgress(db, org(req), ids)).map((r) => ({
        job: r.job_id,
        agent: r.agent,
        state: r.state,
        duration_ms: r.duration_ms,
        error: r.error,
        run: r.uid,
      })),
    };
  });
  api.get('/checks/:id/versions', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    return {
      versions: (await listVersions(db, org(req), c.id)).map((v) => ({
        version: v.version,
        cause: v.cause,
        by: v.created_by,
        at: v.created_at,
        changes: v.changes,
      })),
    };
  });
  api.get('/checks/:id/versions/:n', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const v = (await listVersions(db, org(req), c.id, 1000)).find(
      (x) => x.version === Number(param(req, 'n')),
    );
    return v ? v : notFound(reply);
  });
  api.post('/checks/:id/versions/:n/restore', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const r = await restoreVersion(
      db,
      org(req),
      c.id,
      Number(param(req, 'n')),
      `token:${req.apiToken!.name}`,
    );
    return r.ok ? { restored: true, notes: r.notes } : notFound(reply);
  });
  api.post('/checks/:id/versions/:n/clone', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const id = await cloneVersion(
      db,
      org(req),
      c.id,
      Number(param(req, 'n')),
      `token:${req.apiToken!.name}`,
    );
    return id ? reply.code(201).send({ id }) : notFound(reply);
  });
  api.get('/checks/:id/results', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return notFound(reply);
    const q = req.query as Input;
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 1000);
    const from = q.from ? new Date(String(q.from)) : new Date(Date.now() - 86400_000);
    const to = q.to ? new Date(String(q.to)) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
      return reply.code(400).send({ error: 'from and to must be ISO times' });
    const { rows } = await db.query(
      `SELECT uid, ts, agent_id AS agent, agent_site AS site, status, duration_ms, error, retry, maintenance FROM runs WHERE check_id = $1 AND ts >= $2 AND ts < $3 ORDER BY ts DESC LIMIT $4`,
      [c.id, from, to, limit],
    );
    return { results: rows };
  });
}
