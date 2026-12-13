import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './ingest';
import type { Db } from './db';
import { FormError } from './ui';
import { environmentByName } from './variables';
import type { Input, Json, Num } from './views';
import type { CheckRow } from './dbtypes';

export const TOKEN_PREFIX = 'cs_';

export interface ApiToken {
  id: string;
  name: string;
  role: 'admin' | 'viewer';
  org_id: string;
  org_slug: string;
  org_name: string;
}
declare module 'fastify' {
  interface FastifyRequest {
    apiToken?: ApiToken;
  }
}

export const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** JSON in the API shape -> the field names the web form uses, so both go through the same validation. */
export function checkJsonToForm(b: any): Input {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new FormError('Send a JSON object.');
  const f: Input = {
    name: b.name,
    type: b.type,
    slug: b.slug,
    target: b.target,
    interval_seconds: b.interval_seconds,
    timeout_seconds: b.timeout_seconds ?? 60,
    group_name: b.group ?? '',
    tags: b.tags ?? '',
  };
  if (b.enabled !== false) f.enabled = 'on';
  const sites: { site: string; every_agent?: boolean }[] = Array.isArray(b.sites) ? b.sites : [];
  const agents: string[] = Array.isArray(b.agents) ? b.agents : [];
  f.scope = b.all_agents === false || sites.length || agents.length ? 'pick' : 'all';
  for (const s of sites) {
    if (!s || typeof s.site !== 'string' || !s.site)
      throw new FormError('Each site needs a "site" name.');
    f[`site_mode__${s.site}`] = s.every_agent ? 'all' : 'one';
  }
  f.agent_ids = agents.map(String);
  for (const [k, v] of Object.entries((b.config ?? {}) as Json)) {
    if (k === 'assertions') f.cfg_assertions = Array.isArray(v) ? v.join('\n') : String(v);
    else if (k === 'steps') f.cfg_steps = typeof v === 'string' ? v : JSON.stringify(v);
    else if (k === 'secrets') f.cfg_secrets = Array.isArray(v) ? v.join(',') : String(v);
    else f[`cfg_${k}`] = typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return f;
}

/** "environment": "staging" in the API body -> the form's environment_id (null/absent = default values). */
export const withEnv = async (db: Db, orgId: string, form: Input, body: any): Promise<Input> => {
  const name = body?.environment;
  if (name === undefined || name === null || name === '') return form;
  const id = await environmentByName(db, orgId, String(name));
  if (!id)
    throw new FormError(`Unknown environment "${name}". Create it first (POST /environments).`);
  return { ...form, environment_id: id };
};

/** A check as the API serves it: the row, the name of its environment, and (in a list) its latest run and availability. */
export type ApiCheckRow = CheckRow & {
  environment_name?: string | null;
  last_status?: string | null;
  last_ts?: Date | null;
  avail_24h?: Num;
};

export const publicCheck = (c: ApiCheckRow, full = false, source = false) => {
  const { assertions_text, steps_text, ...parsed } = (c.config ?? {}) as Json;
  let config: Json = parsed;
  if (source) {
    // ?format=source: the shape PUT accepts (assertions as lines, steps as the JSON text), so
    // export and apply round-trip
    const { assertions, steps, ...rest } = parsed;
    config = { ...rest };
    if (typeof assertions_text === 'string' && assertions_text.trim())
      config.assertions = assertions_text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    else if (Array.isArray(assertions) && assertions.length) config.assertions = assertions;
    if (typeof steps_text === 'string' && steps_text.trim()) config.steps = steps_text;
    else if (steps !== undefined && steps !== null && (!Array.isArray(steps) || steps.length))
      config.steps = typeof steps === 'string' ? steps : JSON.stringify(steps);
  }
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    type: c.type,
    target: c.target,
    ...(c.type === 'heartbeat' ? { ping_path: `/ping/${c.ping_token}` } : {}),
    interval_seconds: c.interval_seconds,
    timeout_seconds: c.timeout_seconds,
    enabled: c.enabled,
    group: c.group_name,
    tags: c.tags ?? [],
    environment: c.environment_name ?? null,
    ...(full ? { config } : {}),
    ...(c.last_status !== undefined
      ? {
          last_status: c.last_status,
          last_run_at: c.last_ts,
          availability_24h: c.avail_24h === null ? null : Number(Number(c.avail_24h).toFixed(2)),
        }
      : {}),
  };
};

/** Every route the team API serves ("GET /api/v1/org/checks/:id"), collected as they are registered, so a test can insist each one is documented. */
export const API_ROUTES = new Set<string>();

/** What every route file of the team API shares: the plugin instance, the database, the token's team and the check lookup. */
export interface ApiKit {
  api: FastifyInstance;
  db: Deps['db'];
  cfg: Deps['cfg'];
  deps: Deps;
  org: (req: FastifyRequest) => string;
  loadCheck: (req: FastifyRequest, id: string) => Promise<ApiCheckRow | undefined>;
  notFound: (reply: FastifyReply) => FastifyReply;
}
