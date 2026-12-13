import type { FastifyRequest } from 'fastify';
import type { Db } from '../db';
import { diff, KINDS, sanitizeBody, type Snap } from '../auditsnap';
import type { Input } from '../views';
import { auditWrite, type ActorType, type Outcome } from './chain';

// ---- what is recorded for each change ----

type Describe = (
  req: FastifyRequest,
  db: Db,
) => Promise<{ target?: string; detail?: string }> | { target?: string; detail?: string };
export const body = (req: FastifyRequest) => (req.body ?? {}) as Input;
/** How many values a form field carries: a list is its length, a single value is one, an absent field none. */
const countOf = (v: unknown): number =>
  Array.isArray(v) ? v.length : v === undefined || v === null ? 0 : 1;
export const params = (req: FastifyRequest) => (req.params ?? {}) as Input;
const nameOf =
  (
    table:
      | 'checks'
      | 'agents'
      | 'alert_channels'
      | 'alert_rules'
      | 'maintenance_windows'
      | 'measure_alerts'
      | 'trusted_cas',
  ): Describe =>
  async (req, db) => {
    const id = String(params(req).id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return { target: id };
    const r = await db.query(`SELECT name FROM ${table} WHERE id = $1`, [id]);
    return { target: r.rows[0]?.name ?? id };
  };
const rumSite: Describe = async (req, db) => {
  const id = String(params(req).id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { target: id };
  const r = await db.query('SELECT name FROM rum_sites WHERE id = $1', [id]);
  return { target: r.rows[0]?.name ?? id };
};
const username =
  (q: string): Describe =>
  async (req, db) => {
    const id = String(params(req).uid ?? '');
    const r = /^[0-9a-f-]{36}$/i.test(id)
      ? await db.query('SELECT username FROM users WHERE id = $1', [id])
      : { rows: [] };
    return {
      target: r.rows[0]?.username ?? id,
      detail: q === 'role' ? `role ${body(req).role}` : undefined,
    };
  };

/** Every state-changing route, the label it gets in the log, and what to record about it. Passwords and tokens are never recorded. */
export const ROUTES: Record<string, { action: string; describe?: Describe }> = {
  'POST /checks': {
    action: 'check.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /checks/:id': { action: 'check.update', describe: nameOf('checks') },
  'POST /settings/server': {
    action: 'server_settings.update',
    describe: (r) => ({ target: 'public address', detail: String(body(r).public_url ?? '') }),
  },
  'POST /settings/certificates': {
    action: 'trusted_ca.add',
    describe: (r) => ({ target: String(body(r).name ?? '') || 'certificate' }),
  },
  'POST /settings/certificates/:id/delete': {
    action: 'trusted_ca.remove',
    describe: nameOf('trusted_cas'),
  },
  'POST /self-monitoring': { action: 'self_monitoring.set_up' },
  'POST /sample-data': { action: 'sample_data.load' },
  'POST /sample-data/remove': { action: 'sample_data.remove' },
  'POST /checks/:id/toggle': { action: 'check.pause_resume', describe: nameOf('checks') },
  'POST /checks/:id/run-now': { action: 'check.run_now', describe: nameOf('checks') },
  'POST /checks/:id/versions/:n/restore': {
    action: 'check.restore_version',
    describe: async (r, db) => ({
      target: (await nameOf('checks')(r, db)).target,
      detail: `version ${params(r).n}`,
    }),
  },
  'POST /checks/:id/versions/:n/clone': {
    action: 'check.clone_version',
    describe: async (r, db) => ({
      target: (await nameOf('checks')(r, db)).target,
      detail: `from version ${params(r).n}`,
    }),
  },
  'POST /checks/:id/delete': { action: 'check.delete', describe: nameOf('checks') },
  'POST /checks/bulk': {
    action: 'check.bulk',
    describe: (r) => ({
      target: `${countOf(body(r).ids)} checks`,
      detail: String(body(r).do ?? ''),
    }),
  },
  'POST /checks/:id/duplicate': { action: 'check.duplicate', describe: nameOf('checks') },
  'POST /groups/action': {
    action: 'group.action',
    describe: (r) => ({ target: String(body(r).group ?? ''), detail: String(body(r).do ?? '') }),
  },
  'POST /agents': {
    action: 'agent.create',
    describe: (r) => ({ target: String(body(r).name ?? '') || 'named after its server' }),
  },
  'POST /agents/:id/edit': { action: 'agent.edit', describe: nameOf('agents') },
  'POST /agents/:id/toggle': { action: 'agent.enable_disable', describe: nameOf('agents') },
  'POST /agents/:id/rotate': { action: 'agent.rotate_token', describe: nameOf('agents') },
  'POST /agents/:id/delete': { action: 'agent.delete', describe: nameOf('agents') },
  'POST /alerts/channels': {
    action: 'alert_channel.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /alerts/channels/:id': {
    action: 'alert_channel.update',
    describe: nameOf('alert_channels'),
  },
  'POST /alerts/channels/:id/test': {
    action: 'alert_channel.test',
    describe: nameOf('alert_channels'),
  },
  'POST /alerts/channels/:id/delete': {
    action: 'alert_channel.delete',
    describe: nameOf('alert_channels'),
  },
  'POST /alerts/rules': {
    action: 'alert_rule.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /alerts/rules/:id': {
    action: 'alert_rule.update',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /alerts/rules/:id/duplicate': {
    action: 'alert_rule.duplicate',
    describe: nameOf('alert_rules'),
  },
  'POST /alerts/rules/bulk': {
    action: 'alert_rule.bulk',
    describe: (r) => ({
      target: `${countOf(body(r).ids)} rule${countOf(body(r).ids) === 1 ? '' : 's'}`,
      detail: String(body(r).action ?? ''),
    }),
  },
  'POST /alerts/rules/starter': {
    action: 'alert_rule.starter',
    describe: () => ({ detail: 'the standard set' }),
  },
  'POST /alerts/measures': {
    action: 'measure_alert.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /alerts/measures/:id': {
    action: 'measure_alert.update',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /alerts/measures/:id/delete': {
    action: 'measure_alert.delete',
    describe: nameOf('measure_alerts'),
  },
  'POST /alerts/rules/:id/toggle': { action: 'alert_rule.toggle', describe: nameOf('alert_rules') },
  'POST /alerts/rules/:id/delete': { action: 'alert_rule.delete', describe: nameOf('alert_rules') },
  'POST /variables/set': {
    action: 'variable.save',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  }, // names only; values are plain but not logged
  'POST /variables/:name/delete': {
    action: 'variable.delete',
    describe: (r) => ({ target: String(params(r).name ?? '') }),
  },
  'POST /variables/proxies': {
    action: 'proxy.save',
    describe: (r) => ({ target: String(body(r).name ?? '') }), // the name only; the address may carry a user name
  },
  'POST /variables/proxies/:name/delete': {
    action: 'proxy.delete',
    describe: (r) => ({ target: String(params(r).name ?? '') }),
  },
  'POST /variables/inboxes': {
    action: 'inbox.create',
    describe: (r) => ({
      target: String(body(r).name ?? '')
        .trim()
        .toLowerCase(),
    }), // the name only; the address is a secret
  },
  'POST /variables/inboxes/:name/delete': {
    action: 'inbox.delete',
    describe: (r) => ({ target: String(params(r).name ?? '') }),
  },
  'POST /variables/env': {
    action: 'environment.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /variables/env/:id/rename': {
    action: 'environment.rename',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /variables/env/:id/delete': {
    action: 'environment.delete',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /alerts/ack': { action: 'alert.ack', describe: () => ({}) },
  'POST /alerts/tickets': {
    action: 'alert.ticket_link',
    describe: (r) => ({
      target: String((r.body as Record<string, unknown> | undefined)?.ticket ?? ''),
    }),
  },
  'POST /alerts/tickets/:id/delete': {
    action: 'alert.ticket_unlink',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /alerts/rules/:id/mute': {
    action: 'alert.mute',
    describe: async (r, db) => ({
      target: (await nameOf('alert_rules')(r, db)).target,
      detail: Number(body(r).minutes) > 0 ? `${Number(body(r).minutes)} minutes` : 'unmuted',
    }),
  },
  'POST /slos': {
    action: 'slo.create',
    describe: (r) => ({
      target: String(body(r).name ?? ''),
      detail: `${body(r).objective}% over ${body(r).window_days} days`,
    }),
  },
  'POST /slos/:id/delete': {
    action: 'slo.delete',
    describe: async (r, db) => ({
      target: (await db.query('SELECT name FROM slos WHERE id::text = $1', [String(params(r).id)]))
        .rows[0]?.name,
    }),
  },
  'POST /settings/2fa/start': { action: 'two_factor.start', describe: () => ({}) },
  'POST /settings/2fa/confirm': { action: 'two_factor.enable', describe: () => ({}) },
  'POST /settings/2fa/disable': { action: 'two_factor.disable', describe: () => ({}) },
  'POST /settings/users/:uid/reset-2fa': {
    action: 'two_factor.reset',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT username FROM users WHERE id::text = $1', [String(params(r).uid)])
      ).rows[0]?.username,
    }),
  },
  'POST /status-pages/:id/incidents': {
    action: 'status_incident.create',
    describe: (r) => ({ target: String(body(r).title ?? '') }),
  },
  'POST /status-pages/:id/incidents/:iid/update': {
    action: 'status_incident.update',
    describe: (r) => ({
      target: String(params(r).iid ?? ''),
      detail: String(body(r).status ?? ''),
    }),
  },
  'POST /settings/members/:uid/groups': {
    action: 'member.groups',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT username FROM users WHERE id::text = $1', [String(params(r).uid)])
      ).rows[0]?.username,
      detail: String(body(r).groups ?? '') || 'all groups',
    }),
  },
  'POST /endpoints/tests': {
    action: 'endpoint_test.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /endpoints/tests/:id/toggle': {
    action: 'endpoint_test.toggle',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT name FROM endpoint_tests WHERE id::text = $1', [
          String(params(r).id),
        ])
      ).rows[0]?.name,
    }),
  },
  'POST /endpoints/tests/:id/delete': {
    action: 'endpoint_test.delete',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT name FROM endpoint_tests WHERE id::text = $1', [
          String(params(r).id),
        ])
      ).rows[0]?.name,
    }),
  },
  'POST /endpoints/enroll': {
    action: 'endpoint_token.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /endpoints/enroll/:id/revoke': {
    action: 'endpoint_token.revoke',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT name FROM endpoint_enroll_tokens WHERE id::text = $1', [
          String(params(r).id),
        ])
      ).rows[0]?.name,
    }),
  },
  'POST /endpoints/:id/toggle': {
    action: 'endpoint.enable_disable',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT hostname FROM endpoints WHERE id::text = $1', [String(params(r).id)])
      ).rows[0]?.hostname,
    }),
  },
  'POST /endpoints/:id/delete': {
    action: 'endpoint.delete',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT hostname FROM endpoints WHERE id::text = $1', [String(params(r).id)])
      ).rows[0]?.hostname,
    }),
  },
  'POST /checks/:id/share': { action: 'snapshot.create', describe: nameOf('checks') },
  'POST /snapshots/:id/revoke': {
    action: 'snapshot.revoke',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT title FROM snapshots WHERE id::text = $1', [String(params(r).id)])
      ).rows[0]?.title,
    }),
  },
  'POST /status-pages/:id/subscribers/webhook': {
    action: 'status_subscriber.add_webhook',
    describe: (r) => ({
      target: String(body(r).url ?? '').replace(/(https?:\/\/[^/]+\/).*/, '$1…'),
    }),
  },
  'POST /status-pages/:id/subscribers/:sid/delete': {
    action: 'status_subscriber.remove',
    describe: () => ({}),
  },
  'POST /maintenance': {
    action: 'maintenance.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /maintenance/:id/end': {
    action: 'maintenance.end',
    describe: nameOf('maintenance_windows'),
  },
  'POST /maintenance/:id/delete': {
    action: 'maintenance.delete',
    describe: nameOf('maintenance_windows'),
  },
  'POST /tests/save': {
    action: 'tests.save',
    describe: (r) => ({
      target: String(body(r).path ?? ''),
      detail:
        body(r).do === 'deploy'
          ? `deploy: ${String(body(r).message ?? '').slice(0, 120)}`
          : 'draft',
    }),
  },
  'POST /tests/new': {
    action: 'tests.new_file',
    describe: (r) => ({ target: String(body(r).path ?? '') }),
  },
  'POST /tests/discard': { action: 'tests.discard' },
  'POST /tests/rollback': {
    action: 'tests.rollback',
    describe: (r) => ({
      target: String(body(r).path ?? '') || 'all tests',
      detail: `to ${String(body(r).commit ?? '').slice(0, 12)}`,
    }),
  },
  'POST /tests/delete': {
    action: 'tests.delete',
    describe: (r) => ({ target: String(body(r).path ?? ''), detail: 'draft until deployed' }),
  },
  'POST /tests/builder': {
    action: 'tests.builder_save',
    describe: (r) => ({ target: String(body(r).name ?? '').slice(0, 120), detail: 'draft' }),
  },
  'POST /tests/defaults': { action: 'tests.defaults_save', describe: () => ({}) },
  'POST /agents/:id/location': { action: 'agent.set_location', describe: nameOf('agents') },
  'POST /changes': {
    action: 'change.record',
    describe: (r) => ({ target: String(body(r).title ?? '').slice(0, 120) }),
  },
  'POST /endpoints/apps': {
    action: 'endpoint_app.add',
    describe: (r) => ({ target: String(body(r).domain ?? '').slice(0, 120) }),
  },
  'POST /endpoints/apps/remove': {
    action: 'endpoint_app.remove',
    describe: (r) => ({ target: String(body(r).domain ?? '').slice(0, 120) }),
  },
  'POST /endpoints/enroll/:id/delete': {
    action: 'endpoint_token.delete',
    describe: async (r, db) => ({
      target: (
        await db.query('SELECT name FROM endpoint_enroll_tokens WHERE id::text = $1', [
          String(params(r).id),
        ])
      ).rows[0]?.name,
    }),
  },
  'POST /real-users/new': {
    action: 'real_user_site.create',
    describe: (r) => ({ target: String(body(r).name ?? '').slice(0, 120) }),
  },
  'POST /real-users/:id/delete': {
    action: 'real_user_site.delete',
    describe: rumSite,
  },
  'POST /real-users/:id/enable': { action: 'real_user_site.enable', describe: rumSite },
  'POST /real-users/:id/disable': { action: 'real_user_site.disable', describe: rumSite },
  'POST /real-users/:id/origins': { action: 'real_user_site.set_origins', describe: rumSite },
  'POST /real-users/:id/rotate': { action: 'real_user_site.rotate_key', describe: rumSite },
  'POST /runs/:uid/visual/accept': {
    action: 'run.accept_visual_baseline',
    describe: (r) => ({ target: String(params(r).uid ?? ''), detail: String(body(r).name ?? '') }),
  },
  'POST /settings/email': { action: 'user.change_own_email', describe: () => ({}) },
  'POST /settings/members/add': {
    action: 'member.add',
    describe: (r) => ({ target: String(body(r).username ?? ''), detail: `role ${body(r).role}` }),
  },
  'POST /settings/members/create': {
    action: 'member.create_account',
    describe: (r) => ({
      target: String(body(r).username ?? ''),
      detail: `role ${body(r).role}${body(r).email ? ', invited by email' : ''}`,
    }),
  },
  'POST /settings/members/:uid/role': { action: 'member.set_role', describe: username('role') },
  'POST /settings/members/:uid/remove': { action: 'member.remove', describe: username('') },
  'POST /settings/members/:uid/invite': { action: 'member.send_invite', describe: username('') },
  'POST /settings/users/:uid/password': { action: 'user.reset_password', describe: username('') },
  'POST /settings/users/:uid/disable': { action: 'user.disable_enable', describe: username('') },
  'POST /settings/users/:uid/superadmin': {
    action: 'user.toggle_site_admin',
    describe: username(''),
  },
  'POST /settings/password': { action: 'user.change_own_password' },
  'POST /settings/orgs': {
    action: 'team.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /settings/orgs/:slug/delete': {
    action: 'team.delete',
    describe: (r) => ({ target: String(params(r).slug ?? '') }),
  },
  'POST /settings/tokens': {
    action: 'api_token.create',
    describe: (r) => ({ target: String(body(r).name ?? ''), detail: `role ${body(r).role}` }),
  },
  'POST /settings/tokens/:id/delete': { action: 'api_token.revoke' },
  'POST /status-pages': {
    action: 'status_page.create',
    describe: (r) => ({ target: String(body(r).slug ?? '') }),
  },
  'POST /status-pages/:id': {
    action: 'status_page.update',
    describe: (r) => ({
      target: String(params(r).id ?? ''),
      detail: body(r).published === 'on' ? 'published' : 'draft',
    }),
  },
  'POST /status-pages/:id/components': {
    action: 'status_page.add_component',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /status-pages/:id/components/:cid': {
    action: 'status_page.edit_component',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /status-pages/:id/components/:cid/delete': {
    action: 'status_page.remove_component',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /status-pages/:id/delete': {
    action: 'status_page.delete',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /workflows': {
    action: 'workflow.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /workflows/:id': {
    action: 'workflow.update',
    describe: (r) => ({ target: String(body(r).name ?? params(r).id ?? '') }),
  },
  'POST /workflows/:id/delete': {
    action: 'workflow.delete',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /workflows/:id/test': {
    action: 'workflow.test',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /settings/ai': {
    action: 'ai.update',
    describe: () => ({ target: 'model connection' }),
  },
  'POST /settings/ai/test': {
    action: 'ai.test',
    describe: () => ({ target: 'model connection' }),
  },
  'POST /boards': {
    action: 'board.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /boards/add': {
    action: 'board.update',
    describe: (r) => ({
      target: String(body(r).board ?? ''),
      detail: `added ${String(body(r).query ?? '').slice(0, 200)}`,
    }),
  },
  'POST /boards/:id': {
    action: 'board.update',
    describe: (r) => ({ target: String(body(r).name ?? params(r).id ?? '') }),
  },
  'POST /boards/:id/layout': {
    action: 'board.update',
    describe: (r) => ({ target: String(params(r).id ?? ''), detail: 'arranged the widgets' }),
  },
  'POST /boards/:id/delete': {
    action: 'board.delete',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /settings/roles': {
    action: 'role.create',
    describe: (r) => ({ target: String(body(r).name ?? '') }),
  },
  'POST /settings/roles/:id': {
    action: 'role.update',
    describe: (r) => ({ target: String(params(r).id ?? '') }),
  },
  'POST /settings/roles/:id/delete': {
    action: 'role.delete',
    describe: (r) => ({
      target: String(params(r).id ?? ''),
      detail: body(r).move_to ? `members moved to ${body(r).move_to}` : undefined,
    }),
  },
  'POST /settings/storage/quota': {
    action: 'storage.quota',
    describe: (r) => ({
      target: String(body(r).team ?? ''),
      detail: String(body(r).quota_gb ?? '').trim()
        ? `${String(body(r).quota_gb).trim()} GB`
        : 'no limit',
    }),
  },
  'POST /settings/secrets': {
    action: 'secret.save',
    describe: (r) => ({ target: String(body(r).name ?? '').toUpperCase() }),
  }, // never the value
  'POST /settings/secrets/external': {
    action: 'secret.save',
    describe: (r) => ({
      target: String(body(r).name ?? '').toUpperCase(),
      detail: `from ${String(body(r).provider ?? '')}`,
    }),
  },
  'POST /settings/secrets/:name/delete': {
    action: 'secret.delete',
    describe: (r) => ({ target: String(params(r).name ?? '').toUpperCase() }),
  },
};

/** Which kind of thing an action is about, from the part of its name before the dot. */
const TYPE_OF: Record<string, string> = {
  check: 'check',
  agent: 'agent',
  alert_channel: 'alert_channel',
  alert_rule: 'alert_rule',
  maintenance: 'maintenance',
  slo: 'slo',
  status_page: 'status_page',
  endpoint_test: 'endpoint_test',
  board: 'board',
  member: 'member',
  user: 'user',
  team: 'team',
  api_token: 'api_token',
  environment: 'environment',
  variable: 'variable',
  secret: 'secret',
  role: 'role',
};
export const resourceTypeOf = (action: string): string | null =>
  TYPE_OF[action.split('.')[0]] ?? null;
export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The id in the route (or in what the person typed) that says which thing this change is about, if it is already known. */
export function refBefore(type: string, req: FastifyRequest): string | null {
  const p = params(req);
  if (type === 'variable' || type === 'secret')
    return String(p.name ?? body(req).name ?? '') || null;
  if (type === 'team') return String(p.slug ?? '') || null;
  return String(p.id ?? p.uid ?? '') || null;
}
function nameTyped(type: string, req: FastifyRequest): string | null {
  const b = body(req);
  const v = type === 'status_page' ? b.slug : type === 'member' ? b.username : b.name;
  return v ? String(v) : null;
}

export interface Captured {
  type: string | null;
  before: Snap | null;
  ref: string | null;
}

export async function load(
  db: Db,
  org: string,
  type: string,
  ref: string | null,
  byName: boolean,
): Promise<Snap | null> {
  const k = KINDS[type];
  if (!k || !ref) return null;
  try {
    return byName
      ? ((await k.byName?.(db, org, ref)) ?? null)
      : ((await k.byId?.(db, org, ref)) ?? null);
  } catch (e) {
    console.error('audit snapshot:', (e as Error).message);
    return null;
  }
}

/** Writes the event for one finished request: what the thing looked like before and after, and the field-level difference. */
export async function record(
  db: Db,
  req: FastifyRequest,
  o: {
    who: { name: string; type: ActorType };
    org: { id: string; name: string };
    action: string;
    cap: Captured;
    info: { target?: string; detail?: string };
    outcome: Outcome;
    status: number;
    createdId?: string | null;
    submitted?: unknown;
  },
) {
  const { cap } = o;
  let after: Snap | null = null;
  if (cap.type && o.outcome === 'success') {
    const ref = cap.ref ?? o.createdId ?? null;
    after = ref ? await load(db, o.org.id, cap.type, ref, false) : null;
    if (!after && !cap.ref && !o.createdId)
      after = await load(
        db,
        o.org.id,
        cap.type,
        nameTyped(cap.type, req) ?? o.info.target ?? null,
        true,
      );
  }
  const changes =
    o.outcome === 'success' && (cap.before || after)
      ? diff(cap.before?.data ?? {}, after?.data ?? {})
      : null;
  const snapped = !!(cap.before || after);
  await auditWrite(db, {
    org: o.org,
    actor: o.who.name,
    actorType: o.who.type,
    action: o.action,
    target: o.info.target,
    detail: o.info.detail,
    outcome: o.outcome,
    status: o.status,
    req,
    resource: {
      type: cap.type,
      id: after?.id ?? cap.before?.id ?? cap.ref ?? o.createdId ?? null,
      name: after?.name ?? cap.before?.name ?? o.info.target ?? null,
    },
    changes,
    before: cap.before?.data ?? null,
    after: after?.data ?? null,
    submitted: snapped ? null : (o.submitted ?? sanitizeBody(req.body)),
  });
}
