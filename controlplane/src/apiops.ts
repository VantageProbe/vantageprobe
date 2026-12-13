import { acknowledge, muteRule } from './alerts';
import { addTicket, removeTicket, ticketsByAlert } from './alerttickets';
import { metricsText } from './metrics';
import { QueryError, catalogue, parseQuery, runQuery, toCsv, type Query } from './explore';
import { monthRange, slaReport } from './sla';
import type { Input } from './views';
import type { ApiKit } from './apicommon';
import { isUuid } from './apicommon';
import { param } from './input';

export function registerApiOperations(kit: ApiKit): void {
  const { api, db, cfg, org, notFound } = kit;
  api.get('/metrics', async (req, reply) =>
    reply.type('text/plain; version=0.0.4; charset=utf-8').send(await metricsText(db, org(req))),
  );

  // One engine for questions across checks, real users, devices and apps (see explore.ts); the Explore page asks the same.
  api.get('/measures', async () => ({ sources: catalogue() }));
  api.get('/query', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    let parsed: Query;
    try {
      parsed = parseQuery(q);
    } catch (e) {
      if (e instanceof QueryError) return reply.code(400).send({ error: e.message });
      throw e;
    }
    const r = await runQuery(db, org(req), { ...parsed, top: Math.min(50, Number(q.top) || 50) });
    if (String(q.format ?? '') === 'csv')
      return reply
        .type('text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="vantageprobe-${r.measure.replace(/[^a-z0-9]+/gi, '-')}.csv"`,
        )
        .send(toCsv(r));
    return r;
  });

  api.get('/summary', async (req) => {
    const o = org(req);
    const [c, a, f, r] = await Promise.all([
      db.query(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE enabled)::int AS enabled FROM checks WHERE org_id = $1`,
        [o],
      ),
      db.query(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE enabled AND last_seen > now() - interval '90 seconds')::int AS online FROM agents WHERE org_id = $1 AND NOT system`,
        [o],
      ),
      db.query(
        `SELECT count(*)::int AS n FROM alert_state s JOIN checks c ON c.id = s.check_id WHERE s.state = 'firing' AND c.org_id = $1`,
        [o],
      ),
      db.query(
        `SELECT count(*)::int AS runs, count(*) FILTER (WHERE status = 'failed')::int AS failed, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95
                  FROM runs WHERE org_id = $1 AND ts > now() - interval '24 hours' AND NOT maintenance AND NOT manual`,
        [o],
      ),
    ]);
    const runs = r.rows[0].runs;
    return {
      team: req.apiToken!.org_slug,
      checks: c.rows[0],
      agents: a.rows[0],
      alerts_firing: f.rows[0].n,
      last_24h: {
        runs,
        failed: r.rows[0].failed,
        availability: runs ? Math.round((1000 * (runs - r.rows[0].failed)) / runs) / 10 : null,
        p95_ms: r.rows[0].p95 === null ? null : Math.round(r.rows[0].p95),
      },
    };
  });

  api.get('/alerts', async (req) => {
    const o = org(req);
    const [firing, events] = await Promise.all([
      db.query(
        `SELECT r.id AS rule_id, c.id AS check_id, a.id AS agent_id, r.name AS rule, c.slug AS check, (CASE WHEN a.system THEN (CASE WHEN c.type = 'heartbeat' THEN 'heartbeat' ELSE 'several locations' END) ELSE a.name END) AS agent, r.severity, s.since, s.reading, s.acked_by, s.acked_at, s.ack_note, s.last_notified, s.escalated_at FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id
                  JOIN agents a ON a.id = s.agent_id WHERE s.state = 'firing' AND c.org_id = $1 ORDER BY s.since`,
        [o],
      ),
      db.query(
        `SELECT ts, rule_name AS rule, check_slug AS check, agent_name AS agent, state, message, delivered, detail FROM alert_events WHERE org_id = $1 ORDER BY ts DESC LIMIT 100`,
        [o],
      ),
    ]);
    const tickets = await ticketsByAlert(db, o);
    return {
      firing: firing.rows.map((f) => ({
        ...f,
        tickets: (tickets.get(`${f.rule_id}/${f.check_id}/${f.agent_id}`) ?? []).map((t) => ({
          id: t.id,
          ref: t.ref,
          url: t.url,
          linked_by: t.created_by,
          linked_at: t.created_at,
        })),
      })),
      events: events.rows,
    };
  });

  // Link the ticket an outside ITSM tool opened for a firing alert, so the alert shows where it is being worked.
  api.post('/alerts/tickets', async (req, reply) => {
    const b = (req.body ?? {}) as Input;
    if (![b.rule_id, b.check_id, b.agent_id].every((x) => isUuid(String(x))))
      return reply
        .code(400)
        .send({ error: 'send rule_id, check_id and agent_id from GET /alerts, and ticket' });
    const r = await addTicket(
      db,
      org(req),
      String(b.rule_id),
      String(b.check_id),
      String(b.agent_id),
      b.ticket,
      `token:${req.apiToken!.name}`,
    );
    if (r === null) return notFound(reply);
    if (typeof r === 'string') return reply.code(400).send({ error: r });
    return reply.code(201).send({ id: r.id, ref: r.ref, url: r.url });
  });
  api.delete('/alerts/tickets/:id', async (req, reply) => {
    const id = param(req, 'id');
    return isUuid(id) && (await removeTicket(db, org(req), id))
      ? { removed: true }
      : notFound(reply);
  });

  api.post('/alerts/ack', async (req, reply) => {
    const b = (req.body ?? {}) as Input;
    if (![b.rule_id, b.check_id, b.agent_id].every((x) => isUuid(String(x))))
      return reply
        .code(400)
        .send({ error: 'send rule_id, check_id and agent_id from GET /alerts' });
    return (await acknowledge(
      db,
      org(req),
      String(b.rule_id),
      String(b.check_id),
      String(b.agent_id),
      `token:${req.apiToken!.name}`,
      String(b.note ?? ''),
    ))
      ? { acknowledged: true }
      : notFound(reply);
  });
  api.post('/alerts/rules/:id/mute', async (req, reply) => {
    const id = param(req, 'id');
    const m = Number((req.body as Input)?.minutes);
    if (!isUuid(id) || !Number.isInteger(m) || m < 0 || m > 60 * 24 * 14)
      return reply.code(400).send({ error: 'send {"minutes": 0..20160}; 0 unmutes' });
    return (await muteRule(db, org(req), id, m)) ? { id, muted_minutes: m } : notFound(reply);
  });

  // Long-range trend from hourly rollups: still there after raw runs are deleted
  // (ROLLUP_RETENTION_DAYS, default 3 years).

  api.get('/sla', async (req, reply) => {
    const q = req.query as Input;
    const month = q.month ? monthRange(String(q.month)) : null;
    const from = month?.from ?? (q.from ? new Date(String(q.from)) : null),
      to = month?.to ?? (q.to ? new Date(String(q.to)) : null);
    if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from)
      return reply.code(400).send({ error: 'send month=YYYY-MM, or from and to as ISO times' });
    if (to.getTime() - from.getTime() > 366 * 86400_000)
      return reply.code(400).send({ error: 'the range can be at most one year' });
    const t = q.target === undefined ? undefined : Number(q.target);
    if (t !== undefined && !(t > 0 && t <= 100))
      return reply.code(400).send({ error: 'target must be a percentage above 0 and up to 100' });
    const rows = await slaReport(db, org(req), from, to, {
      group: q.group ? String(q.group) : undefined,
      target: t,
    });
    return {
      from,
      to,
      target: t ?? null,
      checks: rows.map(({ id, name, slug, type, group_name, ...m }) => ({
        id,
        name,
        slug,
        type,
        group: group_name,
        ...m,
      })),
    };
  });

  api.get('/maintenance', async (req) => ({
    windows: (
      await db.query(
        `SELECT w.id, w.name, w.starts_at, w.ends_at, w.weekly, c.slug AS check, a.name AS agent, (w.starts_at <= now() AND w.ends_at > now()) AS active
        FROM maintenance_windows w LEFT JOIN checks c ON c.id = w.check_id LEFT JOIN agents a ON a.id = w.agent_id WHERE w.org_id = $1 AND (w.weekly OR w.ends_at > now() - interval '7 days') ORDER BY w.starts_at DESC`,
        [org(req)],
      )
    ).rows,
  }));
  api.post('/maintenance', async (req, reply) => {
    const b = (req.body ?? {}) as Input;
    const name = String(b.name ?? '').trim();
    const mins = Number(b.minutes);
    const start = b.start ? new Date(String(b.start)) : new Date();
    if (
      !name ||
      !Number.isFinite(mins) ||
      mins < 5 ||
      mins > 60 * 24 * 14 ||
      Number.isNaN(start.getTime())
    )
      return reply.code(400).send({
        error:
          'send {"name": "...", "minutes": 5..20160, "start": optional ISO time, "check": optional check id}',
      });
    const one = async (
      table: 'checks' | 'agents',
      col: 'slug' | 'name',
      v: unknown,
    ): Promise<string | null | undefined> => {
      // by id or by slug/name; null = not given, undefined = no such thing
      if (v === undefined || v === null || v === '') return null;
      const s = String(v);
      return (
        await db.query(
          `SELECT id FROM ${table} WHERE org_id = $1 AND (${isUuid(s) ? 'id = $2::uuid' : `${col} = $2`}) LIMIT 1`,
          [org(req), s],
        )
      ).rows[0]?.id;
    };
    const check = await one('checks', 'slug', b.check);
    if (check === undefined) return reply.code(400).send({ error: 'unknown check' });
    const agent = await one('agents', 'name', b.agent);
    if (agent === undefined) return reply.code(400).send({ error: 'unknown agent' });
    const id = (
      await db.query(
        `INSERT INTO maintenance_windows (name, check_id, agent_id, starts_at, ends_at, weekly, created_by, org_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [
          name.slice(0, 120),
          check,
          agent,
          start.toISOString(),
          new Date(start.getTime() + mins * 60000).toISOString(),
          b.weekly === true,
          `token:${req.apiToken!.name}`,
          org(req),
        ],
      )
    ).rows[0].id;
    return reply.code(201).send({ id });
  });
  api.post('/maintenance/:id/end', async (req, reply) => {
    const id = param(req, 'id');
    const n = isUuid(id)
      ? (
          await db.query(
            `UPDATE maintenance_windows SET ends_at = now() WHERE id = $1 AND NOT weekly AND starts_at < now() AND ends_at > now() AND org_id = $2`,
            [id, org(req)],
          )
        ).rowCount
      : 0;
    return n ? { ended: true } : notFound(reply);
  });

  api.get('/status-pages', async (req) => ({
    pages: (
      await db.query(
        `SELECT p.id, p.slug, p.title, p.published, (SELECT count(*)::int FROM status_page_components c WHERE c.page_id = p.id) AS components
        FROM status_pages p WHERE p.org_id = $1 ORDER BY p.title`,
        [org(req)],
      )
    ).rows.map((p) => ({ ...p, url: `${cfg.publicUrl}/status/${p.slug}` })),
  }));

  api.get('/whoami', async (req) => ({
    team: req.apiToken!.org_slug,
    token: req.apiToken!.name,
    role: req.apiToken!.role,
  }));
}
