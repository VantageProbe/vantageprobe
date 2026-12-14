import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { can } from '../permissions';
import type { Db } from '../db';
import type { Input } from '../views';
import type { AuditLogRow } from '../dbtypes';
import { auditDetailPage, auditFilter, auditPage, auditRows, compactChangesOf } from './read';
import { verifyChain } from './chain';
import { streamStatus } from './stream';
import { cefLine } from './cef';
import { param } from '../input';

const csvCell = (v: unknown) => {
  let s = v instanceof Date ? v.toISOString() : String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}; // a cell that starts with = + - @ must not run as a formula

/**
 * Verify integrity: the whole chain, or, given ?id=&hash= (an anchor kept outside VantageProbe), that the event with that id
 * still has that hash and everything after it follows from it. With a stream configured, also where it stands.
 */
async function verify(db: Db, q: Input, showStream: boolean) {
  const id = String(q.id ?? '').trim();
  const hash = String(q.hash ?? '')
    .trim()
    .toLowerCase();
  if (id || hash) {
    if (!/^\d{1,18}$/.test(id) || !/^[0-9a-f]{64}$/.test(hash))
      return { error: 'give the anchor as id (the event number) and hash (64 hex characters)' };
    return {
      ...(await verifyChain(db, { from: { id: Number(id), hash } })),
      anchor: { id: Number(id), hash },
    };
  }
  const stream = showStream ? await streamStatus(db) : null;
  return { ...(await verifyChain(db)), ...(stream ? { stream } : {}) };
}

export function registerAuditPages(ui: FastifyInstance, db: Db): void {
  const guard = (req: FastifyRequest, reply: FastifyReply) => {
    if (can(req.user, 'audit.view')) return true;
    reply.code(403).send('Your role does not include reading the audit log.');
    return false;
  };
  const html_ = (reply: FastifyReply, body: string) =>
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(body);
  ui.get('/audit', async (req, reply) => {
    if (!guard(req, reply)) return reply;
    const q = req.query as Input;
    const u = req.user!;
    const actors = (
      await db.query(
        `SELECT DISTINCT actor FROM audit_log ${!(u.superadmin && q.scope === 'all') ? 'WHERE org_id = $1' : ''} ORDER BY actor LIMIT 200`,
        !(u.superadmin && q.scope === 'all') ? [u.orgId] : [],
      )
    ).rows.map((r) => r.actor as string);
    return html_(reply, auditPage(u, { ...(await auditRows(db, u, q)), q, actors }));
  });
  ui.get('/audit/verify', async (req, reply) => {
    if (!guard(req, reply)) return reply;
    const r = await verify(db, req.query as Input, !!req.user!.superadmin);
    return reply
      .code('error' in r ? 400 : 200)
      .header('cache-control', 'no-store')
      .send(r);
  });
  ui.get('/audit/:id', async (req, reply) => {
    if (!guard(req, reply)) return reply;
    const u = req.user!;
    const id = param(req, 'id');
    if (!/^\d+$/.test(id)) return reply.code(404).send('Event not found');
    const f = auditFilter(u, { scope: 'x' });
    const r = (
      await db.query(
        `SELECT * FROM audit_log ${f.where ? `${f.where} AND id = $${f.args.length + 1}` : `WHERE id = $1`}`,
        [...f.args, Number(id)],
      )
    ).rows[0];
    if (!r) return reply.code(404).send('Event not found');
    const related = r.resource_id
      ? (
          await db.query(
            'SELECT count(*)::int AS n FROM audit_log WHERE org_id IS NOT DISTINCT FROM $1 AND resource_type = $2 AND resource_id = $3',
            [r.org_id, r.resource_type, r.resource_id],
          )
        ).rows[0].n
      : 0;
    return html_(reply, auditDetailPage(u, r, related));
  });
  ui.get('/audit.csv', async (req, reply) => {
    if (!guard(req, reply)) return reply;
    const u = req.user!;
    const f = auditFilter(u, req.query as Input);
    const r = await db.query(
      `SELECT * FROM audit_log ${f.where} ORDER BY id DESC LIMIT 50000`,
      f.args,
    );
    const csv = [
      'time,team,person,actor_type,action,outcome,resource_type,resource_name,resource_id,target,detail,changes,ip,user_agent,request_id,method,path,status,hash',
      ...r.rows.map((x) =>
        [
          x.ts,
          x.org_name,
          x.actor,
          x.actor_type,
          x.action,
          x.outcome,
          x.resource_type,
          x.resource_name,
          x.resource_id,
          x.target,
          x.detail,
          compactChangesOf(x),
          x.ip,
          x.user_agent,
          x.request_id,
          x.method,
          x.path,
          x.status,
          x.hash,
        ]
          .map(csvCell)
          .join(','),
      ),
    ].join('\n');
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="audit-log.csv"')
      .send(csv);
  });
  // one event per line in Common Event Format, for SIEMs that read it
  ui.get('/audit.cef', async (req, reply) => {
    if (!guard(req, reply)) return reply;
    const f = auditFilter(req.user!, req.query as Input);
    const r = await db.query(
      `SELECT * FROM audit_log ${f.where} ORDER BY id DESC LIMIT 50000`,
      f.args,
    );
    return reply
      .type('text/plain; charset=utf-8')
      .header('content-disposition', 'attachment; filename="audit-log.cef"')
      .send(r.rows.map((x) => cefLine(x)).join('\n'));
  });
  // one JSON event per line: what a log shipper or a SIEM wants
  ui.get('/audit.json', async (req, reply) => {
    if (!guard(req, reply)) return reply;
    const u = req.user!;
    const f = auditFilter(u, req.query as Input);
    const r = await db.query(
      `SELECT * FROM audit_log ${f.where} ORDER BY id DESC LIMIT 50000`,
      f.args,
    );
    return reply
      .type('application/x-ndjson; charset=utf-8')
      .header('content-disposition', 'attachment; filename="audit-log.ndjson"')
      .send(r.rows.map((x) => JSON.stringify(eventJson(x))).join('\n'));
  });
}

export function eventJson(x: AuditLogRow) {
  return {
    id: Number(x.id),
    time: x.ts instanceof Date ? x.ts.toISOString() : x.ts,
    team: x.org_name,
    actor: x.actor,
    actor_type: x.actor_type,
    action: x.action,
    outcome: x.outcome,
    resource: { type: x.resource_type, id: x.resource_id, name: x.resource_name },
    target: x.target,
    detail: x.detail,
    changes: x.changes,
    before: x.before,
    after: x.after,
    submitted: x.submitted,
    ip: x.ip,
    user_agent: x.user_agent,
    method: x.method,
    path: x.path,
    status: x.status,
    request_id: x.request_id,
    hash: x.hash,
    prev_hash: x.prev_hash,
  };
}

/** For a log shipper: GET /api/v1/org/audit?after=<last id>&limit=500, oldest first, so it can keep a cursor. */
export function registerAuditApi(api: FastifyInstance, db: Db): void {
  api.get('/audit', async (req, reply) => {
    const t = req.apiToken!;
    if (t.role !== 'admin')
      return reply.code(403).send({ error: 'reading the audit log needs an admin token' });
    const q = req.query as Input;
    const f = auditFilter({ orgId: t.org_id }, q);
    const limit = Math.min(1000, Math.max(1, Number(q.limit) || 200));
    const asc = /^\d+$/.test(String(q.after ?? ''));
    const rows = (
      await db.query(
        `SELECT * FROM audit_log ${f.where} ORDER BY id ${asc ? 'ASC' : 'DESC'} LIMIT ${limit}`,
        f.args,
      )
    ).rows;
    const next = rows.length ? Number(rows[asc ? rows.length - 1 : 0].id) : null;
    if (q.format === 'cef')
      return reply
        .type('text/plain; charset=utf-8')
        .header('x-next-cursor', next === null ? '' : String(next))
        .send(rows.map((x) => cefLine(x)).join('\n'));
    return {
      events: rows.map(eventJson),
      next,
    };
  });
  api.get('/audit/verify', async (req, reply) => {
    if (req.apiToken!.role !== 'admin')
      return reply.code(403).send({ error: 'needs an admin token' });
    const r = await verify(db, req.query as Input, false);
    return reply.code('error' in r ? 400 : 200).send(r);
  });
}
