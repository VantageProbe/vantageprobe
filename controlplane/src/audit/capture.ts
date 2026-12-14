import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db';
import { sanitizeBody } from '../auditsnap';
import {
  ROUTES,
  UUID,
  body,
  load,
  params,
  record,
  refBefore,
  resourceTypeOf,
  type Captured,
} from './describe';
import { auditWrite, type ActorType } from './chain';

export function registerAudit(ui: FastifyInstance, db: Db): void {
  // Look up the name, and what the thing looks like now, before a change or a delete removes it.
  ui.addHook('preHandler', async (req: FastifyRequest) => {
    const rule = ROUTES[`${req.method} ${req.routeOptions.url}`];
    if (!rule || !req.user) return;
    if (rule.describe) (req as any).auditInfo = await rule.describe(req, db);
    const type = resourceTypeOf(rule.action);
    const ref = type ? refBefore(type, req) : null;
    (req as any).auditCap = {
      type,
      ref,
      before: type && ref ? await load(db, req.user.orgId, type, ref, false) : null,
    } as Captured;
  });
  // Written before the answer goes out (onSend, not onResponse): whoever gets the answer can read the entry at once, and a
  // crash just after answering cannot lose it.
  ui.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    await writeUiEntry(req, reply);
    return payload;
  });
  const writeUiEntry = async (req: FastifyRequest, reply: FastifyReply) => {
    const rule = ROUTES[`${req.method} ${req.routeOptions.url}`];
    if (!rule || !req.user) return;
    const u = req.user;
    const who = { name: u.name, type: 'user' as ActorType };
    const org = { id: u.orgId, name: u.orgName };
    // a request refused before the preHandler (no permission) has not been described yet: name what it tried to change
    const info =
      (req as any).auditInfo ??
      (rule.describe ? await Promise.resolve(rule.describe(req, db)).catch(() => ({})) : {});
    const cap: Captured = (req as any).auditCap ?? {
      type: resourceTypeOf(rule.action),
      ref: null,
      before: null,
    };
    // Someone tried and was not allowed: that is worth knowing even though nothing changed.
    if (reply.statusCode === 403) {
      await record(db, req, {
        who,
        org,
        action: rule.action,
        cap: { ...cap, before: null },
        info,
        outcome: 'denied',
        status: 403,
        submitted: sanitizeBody(req.body),
      });
      return;
    }
    if (reply.statusCode >= 400) return;
    const loc = String(reply.getHeader('location') ?? '');
    if (/[?&]err=/.test(loc)) return; // a form that was refused for what was typed: nothing changed, nothing to record
    const created = UUID.exec(loc.split('?')[0])?.[0] ?? null;
    await record(db, req, {
      who,
      org,
      action: rule.action,
      cap,
      info,
      outcome: 'success',
      status: reply.statusCode,
      createdId: created,
    });
  };
}

/** The REST API (tokens, Terraform, CI): the same record, with the token as the actor. */
const API_ACTIONS: Record<string, string> = {
  'POST /boards': 'board.create',
  'PUT /boards/:id': 'board.update',
  'DELETE /boards/:id': 'board.delete',
  'POST /workflows': 'workflow.create',
  'PUT /workflows/:id': 'workflow.update',
  'DELETE /workflows/:id': 'workflow.delete',
  'POST /workflows/:id/test': 'workflow.test',
  'POST /checks': 'check.create',
  'PUT /checks/:id': 'check.update',
  'DELETE /checks/:id': 'check.delete',
  'POST /checks/:id/enabled': 'check.pause_resume',
  'POST /checks/:id/run': 'check.run_now',
  'PUT /secrets/:name': 'secret.save',
  'DELETE /secrets/:name': 'secret.delete',
  'PUT /proxies/:name': 'proxy.save',
  'DELETE /proxies/:name': 'proxy.delete',
  'PUT /variables/:name': 'variable.save',
  'DELETE /variables/:name': 'variable.delete',
  'POST /environments': 'environment.create',
  'DELETE /environments/:name': 'environment.delete',
  'POST /alerts/channels': 'alert_channel.create',
  'PUT /alerts/channels/:id': 'alert_channel.update',
  'DELETE /alerts/channels/:id': 'alert_channel.delete',
  'POST /alerts/rules': 'alert_rule.create',
  'PUT /alerts/rules/:id': 'alert_rule.update',
  'DELETE /alerts/rules/:id': 'alert_rule.delete',
  'POST /alerts/ack': 'alert.ack',
  'POST /alerts/tickets': 'alert.ticket_link',
  'POST /alerts/tickets/:id/delete': 'alert.ticket_unlink',
  'POST /alerts/rules/:id/mute': 'alert.mute',
  'POST /maintenance': 'maintenance.create',
  'POST /maintenance/:id/end': 'maintenance.end',
  'DELETE /maintenance/:id': 'maintenance.delete',
  'POST /slos': 'slo.create',
  'DELETE /slos/:id': 'slo.delete',
  'POST /endpoint-tests': 'endpoint_test.create',
  'DELETE /endpoint-tests/:id': 'endpoint_test.delete',
  'POST /status-pages': 'status_page.create',
  'PUT /status-pages/:id': 'status_page.update',
  'DELETE /status-pages/:id': 'status_page.delete',
};

const apiRoute = (req: FastifyRequest) => (req.routeOptions.url ?? '').replace('/api/v1/org', '');

export function registerApiAudit(api: FastifyInstance, db: Db): void {
  api.addHook('preHandler', async (req: FastifyRequest) => {
    if (req.method === 'GET' || !req.apiToken) return;
    const action = API_ACTIONS[`${req.method} ${apiRoute(req)}`];
    const type = action ? resourceTypeOf(action) : null;
    const ref = type ? refBefore(type, req) : null;
    (req as any).auditCap = {
      type,
      ref,
      before: type && ref ? await load(db, req.apiToken.org_id, type, ref, false) : null,
    } as Captured;
  });
  // the id of what a create returned, so the "after" can be read
  // and the entry itself, written before the answer goes out (see registerAudit)
  api.addHook('onSend', async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (typeof payload === 'string' && req.method !== 'GET') {
      const m = /"id":"([0-9a-f-]{36})"/i.exec(payload.slice(0, 400));
      if (m) (req as any).auditCreated = m[1];
    }
    await writeApiEntry(req, reply);
    return payload;
  });
  const writeApiEntry = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method === 'GET' || !req.apiToken) return;
    const t = req.apiToken;
    const action =
      API_ACTIONS[`${req.method} ${apiRoute(req)}`] ??
      `api.${req.method.toLowerCase()} ${apiRoute(req)}`;
    const cap: Captured = (req as any).auditCap ?? { type: null, ref: null, before: null };
    const p = params(req);
    const info = { target: String(p.id ?? p.name ?? body(req).name ?? '') || undefined };
    const who = { name: `token:${t.name}`, type: 'token' as ActorType };
    const org = { id: t.org_id, name: t.org_name };
    if (reply.statusCode === 403) {
      await record(db, req, {
        who,
        org,
        action,
        cap: { ...cap, before: null },
        info,
        outcome: 'denied',
        status: 403,
      });
      return;
    }
    if (reply.statusCode >= 400) return;
    await record(db, req, {
      who,
      org,
      action,
      cap,
      info,
      outcome: 'success',
      status: reply.statusCode,
      createdId: (req as any).auditCreated ?? null,
    });
  };
}

export async function auditEvent(
  db: Db,
  req: FastifyRequest,
  action: string,
  org: { id: string; name: string } | null,
  target?: string,
  detail?: string,
) {
  await auditWrite(db, {
    org,
    actor: req.user?.name ?? 'anonymous',
    actorType: req.user ? 'user' : 'anonymous',
    action,
    target,
    detail,
    req,
  });
}
