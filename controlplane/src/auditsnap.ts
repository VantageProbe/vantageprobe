/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import type { Db } from './db';
import { ALL_KEYS } from './permissions';

/** The audit log's view of a thing: the same fields before and after a change, with nothing in them that must not be kept. */
export interface Snap {
  id: string;
  name: string;
  data: Record<string, unknown>;
}

// Columns that are noise in a diff (they change on every save) or never belong in a log (hashes,
// keys, ciphertext).
const NOISE =
  /^(id|org_id|created_at|updated_at|last_seen|last_used|last_notified|since|checked_at|leader|version)$/;
const SECRETISH =
  /(^|_)(token|secret|password|passwd|hash|enc|cipher|totp|salt|key)(_|$)|authorization|cookie|api[-_]?key|bearer/i;
const stripUserinfo = (s: string) => s.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1[redacted]@');

/** A value as it may be logged: secrets replaced, long text cut, dates as ISO, credentials in URLs removed. */
export function safeValue(key: string, v: unknown, depth = 0): unknown {
  if (v === null || v === undefined) return null;
  if (SECRETISH.test(key)) return v === '' ? '' : '[redacted]';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') return stripUserinfo(v).slice(0, 500);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v))
    return depth > 3 ? '[…]' : v.slice(0, 50).map((x) => safeValue(key, x, depth + 1));
  if (typeof v === 'object') {
    if (depth > 3) return '[…]';
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 80))
      out[k] = safeValue(k, x, depth + 1);
    return out;
  }
  return String(v);
}

/** A table row as a snapshot: noise and secrets out, values made safe. */
export function rowData(row: Record<string, any>, drop: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (NOISE.test(k) || drop.includes(k)) continue;
    out[k] = safeValue(k, v);
  }
  return out;
}

const fingerprint = (v: unknown) =>
  createHash('sha256')
    .update(String(v ?? ''))
    .digest('hex')
    .slice(0, 8);
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

type Loader = (db: Db, org: string, ref: string) => Promise<Snap | null>;
/** byId: how to find the thing from the id in the route. byName: how to find a thing that was just created, from what was typed. */
interface Kind {
  label: string;
  byId?: Loader;
  byName?: Loader;
}

const simple = (table: string, nameCol: string, label: string, drop: string[] = []): Kind => {
  const load =
    (col: string): Loader =>
    async (db, org, ref) => {
      if (col === 'id' && !isUuid(ref)) return null;
      const r = (
        await db
          .query(
            `SELECT * FROM ${table} WHERE ${col} = $1 AND org_id = $2 ORDER BY ctid DESC LIMIT 1`,
            [ref, org],
          )
          .catch(() => ({ rows: [] }))
      ).rows[0];
      return r
        ? { id: String(r.id), name: String(r[nameCol] ?? r.id), data: rowData(r, drop) }
        : null;
    };
  return { label, byId: load('id'), byName: load(nameCol) };
};

export const KINDS: Record<string, Kind> = {
  check: {
    label: 'Check',
    byId: async (db, org, ref) => (isUuid(ref) ? loadCheck(db, org, 'c.id = $1', ref) : null),
    byName: (db, org, ref) => loadCheck(db, org, 'c.name = $1', ref),
  },
  agent: simple('agents', 'name', 'Agent', ['hostname']),
  alert_channel: {
    label: 'Alert channel',
    byId: async (db, org, ref) => (isUuid(ref) ? loadChannel(db, org, 'id = $1', ref) : null),
    byName: (db, org, ref) => loadChannel(db, org, 'name = $1', ref),
  },
  alert_rule: simple('alert_rules', 'name', 'Alert rule'),
  maintenance: simple('maintenance_windows', 'name', 'Maintenance window'),
  slo: simple('slos', 'name', 'SLO'),
  board: simple('boards', 'name', 'Board'),
  endpoint_test: simple('endpoint_tests', 'name', 'Endpoint test'),
  environment: simple('environments', 'name', 'Environment'),
  status_page: {
    label: 'Status page',
    byId: async (db, org, ref) => (isUuid(ref) ? loadPage(db, org, 'p.id = $1', ref) : null),
    byName: (db, org, ref) => loadPage(db, org, 'p.slug = $1', ref),
  },
  member: {
    label: 'Member',
    byId: async (db, org, ref) => (isUuid(ref) ? loadMember(db, org, 'u.id = $1', ref) : null),
    byName: (db, org, ref) => loadMember(db, org, 'lower(u.username) = lower($1)', ref),
  },
  user: {
    label: 'User',
    byId: async (db, _org, ref) => {
      if (!isUuid(ref)) return null;
      const u = (
        await db.query(
          'SELECT id, username, email, disabled, superadmin, totp_enabled FROM users WHERE id = $1',
          [ref],
        )
      ).rows[0];
      return u ? { id: u.id, name: u.username, data: rowData(u) } : null;
    },
  },
  api_token: {
    label: 'API token',
    byId: async (db, org, ref) => {
      if (!isUuid(ref)) return null;
      const t = (
        await db.query('SELECT id, name, role FROM api_tokens WHERE id = $1 AND org_id = $2', [
          ref,
          org,
        ])
      ).rows[0];
      return t ? { id: t.id, name: t.name, data: rowData(t) } : null;
    },
    byName: async (db, org, ref) => {
      const t = (
        await db.query(
          'SELECT id, name, role FROM api_tokens WHERE name = $1 AND org_id = $2 ORDER BY ctid DESC LIMIT 1',
          [ref, org],
        )
      ).rows[0];
      return t ? { id: t.id, name: t.name, data: rowData(t) } : null;
    },
  },
  // A role: its name and each permission it grants, so a change reads "checks.delete: nothing →
  // yes" or "yes → nothing".
  role: {
    label: 'Role',
    byId: async (db, org, ref) => loadRole(db, org, 'slug = $2', ref),
    byName: (db, org, ref) => loadRole(db, org, 'name = $2', ref),
  },
  team: {
    label: 'Team',
    byId: async (db, _org, ref) => {
      const t = (
        await db.query('SELECT id, slug, name FROM orgs WHERE slug = $1 OR id::text = $1', [ref])
      ).rows[0];
      return t ? { id: t.id, name: t.name, data: rowData(t) } : null;
    },
    byName: async (db, _org, ref) => {
      const t = (
        await db.query(
          'SELECT id, slug, name FROM orgs WHERE name = $1 ORDER BY ctid DESC LIMIT 1',
          [ref],
        )
      ).rows[0];
      return t ? { id: t.id, name: t.name, data: rowData(t) } : null;
    },
  },
  // Variables and secrets: the name and whether the value changed (a short fingerprint), never the
  // value.
  variable: {
    label: 'Variable',
    byId: async (db, org, ref) => {
      const rows = (
        await db
          .query(
            `SELECT v.name, e.name AS environment, v.value FROM variables v LEFT JOIN environments e ON e.id = v.env_id WHERE v.name = $1 AND v.org_id = $2 ORDER BY e.name NULLS FIRST`,
            [ref, org],
          )
          .catch(() => ({ rows: [] }))
      ).rows;
      return rows.length
        ? {
            id: ref,
            name: ref,
            data: Object.fromEntries(
              rows.map((r) => [
                `value (${r.environment ?? 'default'})`,
                `fingerprint ${fingerprint(r.value)}`,
              ]),
            ),
          }
        : null;
    },
    byName: async (db, org, ref) => KINDS.variable.byId!(db, org, ref),
  },
  secret: {
    label: 'Secret',
    byId: async (db, org, ref) => {
      const r = (
        await db
          .query(
            `SELECT name, ciphertext, provider, reference FROM secrets WHERE upper(name) = upper($1) AND org_id = $2`,
            [ref, org],
          )
          .catch(() => ({ rows: [] }))
      ).rows[0];
      return r
        ? {
            id: r.name,
            name: r.name,
            data: {
              value: r.ciphertext
                ? `fingerprint ${fingerprint(r.ciphertext)}`
                : `${r.provider}: ${JSON.stringify(r.reference)}`,
            },
          }
        : null;
    },
    byName: async (db, org, ref) => KINDS.secret.byId!(db, org, ref),
  },
};

async function loadRole(db: Db, org: string, cond: string, ref: string): Promise<Snap | null> {
  const r = (
    await db.query(
      `SELECT slug, name, description, permissions FROM roles WHERE org_id = $1 AND ${cond} ORDER BY ctid DESC LIMIT 1`,
      [org, ref],
    )
  ).rows[0];
  if (!r) return null;
  const all = (r.permissions as string[]).includes('*');
  const perms = Object.fromEntries(
    ALL_KEYS.filter((k) => all || (r.permissions as string[]).includes(k)).map((k) => [k, 'yes']),
  ); // only what is granted, so a removal reads "yes → nothing"
  return {
    id: r.slug,
    name: r.name,
    data: {
      name: r.name,
      description: r.description,
      ...(all ? { everything: 'yes' } : {}),
      permissions: perms,
    },
  };
}

async function loadCheck(db: Db, org: string, cond: string, ref: string): Promise<Snap | null> {
  const c = (
    await db
      .query(
        `SELECT c.*, (SELECT e.name FROM environments e WHERE e.id = c.environment_id) AS environment,
      COALESCE((SELECT array_agg(a.name ORDER BY a.name) FROM check_agents ca JOIN agents a ON a.id = ca.agent_id WHERE ca.check_id = c.id), '{}') AS agents,
      COALESCE((SELECT array_agg(cs.site || CASE WHEN cs.every_agent THEN ' (every agent)' ELSE ' (one agent)' END ORDER BY cs.site) FROM check_sites cs WHERE cs.check_id = c.id), '{}') AS sites
    FROM checks c WHERE ${cond} AND c.org_id = $2 ORDER BY c.ctid DESC LIMIT 1`,
        [ref, org],
      )
      .catch(() => ({ rows: [] }))
  ).rows[0];
  if (!c) return null;
  const { environment_id: _e, ...rest } = c;
  return { id: c.id, name: c.name, data: rowData(rest) };
}
async function loadChannel(db: Db, org: string, cond: string, ref: string): Promise<Snap | null> {
  const c = (
    await db
      .query(
        `SELECT * FROM alert_channels WHERE ${cond} AND org_id = $2 ORDER BY ctid DESC LIMIT 1`,
        [ref, org],
      )
      .catch(() => ({ rows: [] }))
  ).rows[0];
  if (!c) return null;
  let host = '';
  try {
    host = new URL(c.url).host;
  } catch {
    host = '';
  }
  const { url: _u, sign_secret: s, settings: st, ...rest } = c;
  // What the channel says is recorded (so a changed template shows in the log); a header value that
  // is not a template could be a pasted credential, so it is not.
  const settings =
    st && typeof st === 'object'
      ? {
          ...st,
          ...(Array.isArray(st.headers)
            ? {
                headers: Object.fromEntries(
                  st.headers.map((h: { name: string; value: string }) => [
                    h.name,
                    /\{\{/.test(h.value) ? h.value : '[not recorded]',
                  ]),
                ),
              }
            : {}),
        }
      : null;
  return {
    id: c.id,
    name: c.name,
    data: {
      ...rowData(rest),
      url_host: host,
      signed: !!s,
      ...(settings ? { settings: safeValue('settings', settings) } : {}),
    },
  };
}
async function loadPage(db: Db, org: string, cond: string, ref: string): Promise<Snap | null> {
  const p = (
    await db
      .query(
        `SELECT p.id, p.slug, p.title, p.description, p.banner, p.published, p.custom_domain, p.accent, p.footer, p.home_url, (p.logo_type IS NOT NULL) AS has_logo,
      COALESCE((SELECT array_agg(pc.label ORDER BY pc.position, pc.label) FROM status_page_components pc WHERE pc.page_id = p.id), '{}') AS components,
      COALESCE((SELECT array_agg(c.name ORDER BY c.name) FROM status_page_channels sc JOIN alert_channels c ON c.id = sc.channel_id WHERE sc.page_id = p.id), '{}') AS notifies
    FROM status_pages p WHERE ${cond} AND p.org_id = $2 ORDER BY p.ctid DESC LIMIT 1`,
        [ref, org],
      )
      .catch(() => ({ rows: [] }))
  ).rows[0];
  return p ? { id: p.id, name: p.title ?? p.slug, data: rowData(p) } : null;
}
async function loadMember(db: Db, org: string, cond: string, ref: string): Promise<Snap | null> {
  const m = (
    await db
      .query(
        `SELECT u.id, u.username, m.role, m.source,
      COALESCE((SELECT array_agg(g.group_name ORDER BY g.group_name) FROM member_groups g WHERE g.org_id = m.org_id AND g.user_id = u.id), '{}') AS groups
    FROM org_members m JOIN users u ON u.id = m.user_id WHERE ${cond} AND m.org_id = $2`,
        [ref, org],
      )
      .catch(() => ({ rows: [] }))
  ).rows[0];
  return m
    ? {
        id: m.id,
        name: m.username,
        data: rowData({ username: m.username, role: m.role, source: m.source, groups: m.groups }),
      }
    : null;
}

/** Field-level differences between two snapshots: [{ field, from, to }]. Nested objects are walked, so "config.expect_status" is its own line. */
export interface Change {
  field: string;
  from: unknown;
  to: unknown;
}
export function diff(before: unknown, after: unknown, prefix = '', out: Change[] = []): Change[] {
  const obj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (obj(before) && obj(after)) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)]))
      diff(before[k], after[k], prefix ? `${prefix}.${k}` : k, out);
  } else if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
    if (obj(before) || obj(after)) {
      // a whole object appeared or disappeared: list its fields rather than one blob
      const side = (obj(after) ? after : before) as Record<string, unknown>;
      for (const k of Object.keys(side))
        diff(
          obj(before) ? before[k] : undefined,
          obj(after) ? after[k] : undefined,
          prefix ? `${prefix}.${k}` : k,
          out,
        );
    } else out.push({ field: prefix || '(value)', from: before ?? null, to: after ?? null });
  }
  return out.slice(0, 200);
}

/** Request body as received, with anything credential-like removed and long text cut, for events no snapshot describes. */
export function sanitizeBody(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>).slice(0, 40)) {
    if (/pass|secret|token|value|credential|key|auth|cookie|code/i.test(k)) {
      out[k] = '[not recorded]';
      continue;
    }
    out[k] =
      typeof v === 'string'
        ? stripUserinfo(v).slice(0, 300)
        : Array.isArray(v)
          ? v.slice(0, 20).map((x) => (typeof x === 'string' ? x.slice(0, 100) : x))
          : v;
  }
  return Object.keys(out).length ? out : null;
}
