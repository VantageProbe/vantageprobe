import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sha256, type User } from './auth';
import { auditWrite } from './audit';
import { asSystem, type Db } from './db';
import { esc, html, layout, when, type Input } from './views';
import type { OrgRow, UserRow } from './dbtypes';
import { param } from './input';

/**
 * SCIM 2.0 (RFC 7643/7644) so Okta, Entra ID, OneLogin, Keycloak and the like can create, update
 * and deactivate accounts and
 * team membership. Groups are teams: a group named `<team-slug>:admin` or `<team-slug>:viewer`
 * holds that team's members.
 * Authenticated by a bearer token that a site administrator creates; the token is stored hashed.
 * SCIM never touches site administrators and never makes one.
 */
const U_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User',
  G_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  ERR = 'urn:ietf:params:scim:api:messages:2.0:Error',
  PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{1,60}$/;
const UNUSABLE = 'scim$-$-';
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

class ScimError extends Error {
  constructor(
    readonly status: number,
    msg: string,
    readonly scimType?: string,
  ) {
    super(msg);
  }
}
type ScimOrg = Pick<OrgRow, 'id' | 'slug'>;
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

type ScimUserRow = Pick<
  UserRow,
  'id' | 'username' | 'email' | 'external_id' | 'disabled' | 'created_at' | 'superadmin'
>;

const userJson = (r: ScimUserRow, base: string): Obj => ({
  schemas: [U_SCHEMA],
  id: r.id,
  externalId: r.external_id ?? undefined,
  userName: r.username,
  name: { formatted: r.username },
  emails: r.email ? [{ value: r.email, primary: true }] : [],
  active: !r.disabled,
  meta: {
    resourceType: 'User',
    created: new Date(r.created_at).toISOString(),
    location: `${base}/scim/v2/Users/${r.id}`,
  },
});

const boolOf = (v: unknown): boolean => (typeof v === 'string' ? v.toLowerCase() === 'true' : !!v);

/** The attributes a request wants to set, from either a full resource (POST/PUT) or a flat map. */
function attrsOf(b: Obj): {
  userName?: string;
  externalId?: string | null;
  email?: string | null;
  active?: boolean;
} {
  const out: ReturnType<typeof attrsOf> = {};
  if (b.userName !== undefined) out.userName = String(b.userName).trim();
  if (b.externalId !== undefined)
    out.externalId = b.externalId === null ? null : String(b.externalId).slice(0, 200);
  if (Array.isArray(b.emails)) {
    const e = b.emails.find((x: Obj) => x.primary) ?? b.emails[0];
    out.email = e?.value ? String(e.value).trim().toLowerCase().slice(0, 200) : null;
  }
  if (b.active !== undefined) out.active = boolOf(b.active);
  return out;
}

function flattenPatch(body: Obj): Obj {
  if (!Array.isArray(body.Operations) && !Array.isArray(body.operations))
    throw new ScimError(400, 'A PATCH needs Operations.', 'invalidSyntax');
  const flat: Obj = {};
  for (const op of body.Operations ?? body.operations) {
    const kind = String(op.op ?? '').toLowerCase();
    if (!['add', 'replace', 'remove'].includes(kind))
      throw new ScimError(400, `Unknown operation "${op.op}".`, 'invalidSyntax');
    const path = typeof op.path === 'string' ? op.path : '';
    if (!path && op.value && typeof op.value === 'object') {
      Object.assign(flat, op.value);
      continue;
    }
    const key = path.replace(/^urn:[^:]+(:[^:]+)*:/, '').split('[')[0];
    if (kind === 'remove') {
      flat[key] = key === 'active' ? false : null;
      continue;
    }
    if (key === 'emails' || key === 'emails.value')
      flat.emails = Array.isArray(op.value) ? op.value : [{ value: op.value, primary: true }];
    else flat[key] = op.value;
  }
  return flat;
}

function parseFilter(
  f: unknown,
  allowed: Record<string, string>,
): { col: string; val: string } | null {
  if (typeof f !== 'string' || !f.trim()) return null;
  const m = /^\s*([A-Za-z.]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(f);
  const col = m && allowed[m[1].toLowerCase()];
  if (!m || !col)
    throw new ScimError(
      400,
      'Only "<attribute> eq \\"value\\"" filters on userName, externalId, emails.value and displayName are supported.',
      'invalidFilter',
    );
  return { col, val: m[2].replace(/\\(.)/g, '$1') };
}

const attr = (name: string, type: string, o: Obj = {}): Obj => ({
  name,
  type,
  multiValued: false,
  description: '',
  required: false,
  caseExact: false,
  mutability: 'readWrite',
  returned: 'default',
  uniqueness: 'none',
  ...o,
});
/** The attributes VantageProbe reads and writes. Anything else a provider sends is accepted and ignored. */
const SCHEMAS: Obj[] = [
  {
    id: U_SCHEMA,
    name: 'User',
    description:
      'A person who can sign in. Created without a password: they use single sign-on, or an administrator sends a password link.',
    attributes: [
      attr('userName', 'string', {
        description: 'The sign-in name: letters, digits and . _ @ -, 2 to 61 characters.',
        required: true,
        uniqueness: 'server',
      }),
      attr('externalId', 'string', {
        description: "The identity provider's own identifier for the person.",
        caseExact: true,
      }),
      attr('name', 'complex', {
        description: 'Read only: the formatted name is the user name.',
        mutability: 'readOnly',
        subAttributes: [attr('formatted', 'string', { mutability: 'readOnly' })],
      }),
      attr('emails', 'complex', {
        multiValued: true,
        description: 'The first primary address is used.',
        subAttributes: [
          attr('value', 'string', { uniqueness: 'server' }),
          attr('primary', 'boolean'),
        ],
      }),
      attr('active', 'boolean', {
        description: 'False disables the account and ends its sessions.',
      }),
    ],
  },
  {
    id: G_SCHEMA,
    name: 'Group',
    description:
      'A team and role. The group name is <team-slug>:<role>, where the role is admin, viewer or one of the team’s own, and both must exist.',
    attributes: [
      attr('displayName', 'string', {
        required: true,
        mutability: 'immutable',
        uniqueness: 'server',
        description: 'The team and role, for example payments:viewer.',
      }),
      attr('members', 'complex', {
        multiValued: true,
        description:
          'Users with this role in the team. A role set manually in VantageProbe is never changed from here.',
        subAttributes: [
          attr('value', 'string', { mutability: 'immutable', description: 'The user id.' }),
          attr('display', 'string', { mutability: 'readOnly' }),
        ],
      }),
    ],
  },
];
const withMeta = (s: Obj, b: string): Obj => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  ...s,
  meta: { resourceType: 'Schema', location: `${b}/scim/v2/Schemas/${s.id}` },
});

export async function createScimToken(db: Db, name: string, actor: string): Promise<string> {
  const token = `scim_${randomBytes(32).toString('base64url')}`;
  await asSystem(() =>
    db.query('INSERT INTO scim_tokens (name, token_hash, created_by) VALUES ($1,$2,$3)', [
      name.slice(0, 80) || 'SCIM',
      sha256(token),
      actor,
    ]),
  );
  return token;
}

export function registerScim(root: FastifyInstance, db: Db): void {
  root.register(async (app) => {
    app.addContentTypeParser(
      ['application/scim+json', 'application/json'],
      { parseAs: 'string' },
      (_req, body, done) => {
        try {
          done(null, body ? JSON.parse(body as string) : {});
        } catch {
          done(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
        }
      },
    );
    const base = (req: FastifyRequest) => `${req.protocol}://${req.headers.host}`;
    const send = (reply: FastifyReply, code: number, body: unknown) =>
      reply
        .code(code)
        .type('application/scim+json; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(body);
    const errBody = (status: number, detail: string, scimType?: string) => ({
      schemas: [ERR],
      status: String(status),
      detail,
      ...(scimType ? { scimType } : {}),
    });

    app.addHook('onRequest', async (req, reply) => {
      const h = req.headers.authorization;
      const tok = h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
      const row = tok.startsWith('scim_')
        ? (
            await asSystem(() =>
              db.query(
                'UPDATE scim_tokens SET last_used = now() WHERE token_hash = $1 AND NOT revoked RETURNING id',
                [sha256(tok)],
              ),
            )
          ).rows[0]
        : null;
      if (!row)
        return send(
          reply.header('www-authenticate', 'Bearer'),
          401,
          errBody(401, 'A valid SCIM bearer token is required.'),
        );
    });
    app.setErrorHandler((e: Error & { statusCode?: number }, _req, reply) => {
      if (e instanceof ScimError)
        return send(reply, e.status, errBody(e.status, e.message, e.scimType));
      return send(
        reply,
        e.statusCode ?? 500,
        errBody(
          e.statusCode ?? 500,
          e.statusCode && e.statusCode < 500 ? e.message : 'Internal error',
        ),
      );
    });
    const run = <T>(fn: () => Promise<T>) => asSystem(fn);

    // ---- discovery ----
    app.get('/scim/v2/ServiceProviderConfig', async (_req, reply) =>
      send(reply, 200, {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
        patch: { supported: true },
        bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
        filter: { supported: true, maxResults: 200 },
        changePassword: { supported: false },
        sort: { supported: false },
        etag: { supported: false },
        authenticationSchemes: [
          {
            type: 'oauthbearertoken',
            name: 'Bearer token',
            description: 'A token created under Settings → SCIM',
          },
        ],
      }),
    );
    app.get('/scim/v2/ResourceTypes', async (_req, reply) =>
      send(reply, 200, {
        schemas: [LIST],
        totalResults: 2,
        Resources: [
          {
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
            id: 'User',
            name: 'User',
            endpoint: '/Users',
            schema: U_SCHEMA,
          },
          {
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
            id: 'Group',
            name: 'Group',
            endpoint: '/Groups',
            schema: G_SCHEMA,
          },
        ],
      }),
    );
    app.get('/scim/v2/Schemas', async (req, reply) => {
      const b = base(req);
      return send(reply, 200, {
        schemas: [LIST],
        totalResults: SCHEMAS.length,
        startIndex: 1,
        itemsPerPage: SCHEMAS.length,
        Resources: SCHEMAS.map((s) => withMeta(s, b)),
      });
    });
    app.get('/scim/v2/Schemas/:id', async (req, reply) => {
      const s = SCHEMAS.find((x) => x.id === param(req, 'id'));
      if (!s) throw new ScimError(404, 'Schema not found.');
      return send(reply, 200, withMeta(s, base(req)));
    });

    // ---- users ----
    const COLS = 'id, username, email, external_id, disabled, created_at, superadmin';
    const load = async (id: string): Promise<ScimUserRow> => {
      const r = isUuid(id)
        ? (await run(() => db.query(`SELECT ${COLS} FROM users WHERE id = $1`, [id]))).rows[0]
        : null;
      if (!r) throw new ScimError(404, 'User not found.');
      return r;
    };
    const guard = (r: ScimUserRow) => {
      if (r.superadmin)
        throw new ScimError(
          403,
          'Site administrators are managed in VantageProbe, not through SCIM.',
        );
    };
    const apply = async (id: string, a: ReturnType<typeof attrsOf>, actor = 'scim') => {
      if (a.userName !== undefined && !USERNAME.test(a.userName))
        throw new ScimError(
          400,
          'userName may use letters, digits and . _ @ - (2 to 61 characters).',
          'invalidValue',
        );
      try {
        await run(async () => {
          if (a.userName !== undefined)
            await db.query('UPDATE users SET username = $2 WHERE id = $1', [id, a.userName]);
          if (a.externalId !== undefined)
            await db.query('UPDATE users SET external_id = $2 WHERE id = $1', [id, a.externalId]);
          if (a.email !== undefined)
            await db.query('UPDATE users SET email = $2 WHERE id = $1', [id, a.email]);
          if (a.active !== undefined) {
            await db.query('UPDATE users SET disabled = $2 WHERE id = $1', [id, !a.active]);
            if (!a.active) await db.query('DELETE FROM sessions WHERE user_id = $1', [id]); // deactivation takes effect now, not at the next expiry
          }
        });
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw new ScimError(
            409,
            'Another user already has that userName or email.',
            'uniqueness',
          );
        throw e;
      }
      void actor;
    };

    app.get('/scim/v2/Users', async (req, reply) => {
      const q = req.query as Record<string, string>;
      const f = parseFilter(q.filter, {
        username: 'lower(username)',
        externalid: 'external_id',
        'emails.value': 'lower(email)',
      });
      const start = Math.min(1_000_000_000, Math.max(1, Math.floor(Number(q.startIndex)) || 1)),
        count = Math.min(200, Math.max(0, Math.floor(Number(q.count ?? 100)) || 0));
      const where = f
        ? `WHERE ${f.col} = ${f.col.startsWith('lower') ? 'lower($1)' : '$1'} AND NOT superadmin`
        : 'WHERE NOT superadmin';
      const args = f ? [f.val] : [];
      const total = (
        await run(() => db.query(`SELECT count(*)::int AS n FROM users ${where}`, args))
      ).rows[0].n;
      const rows = count
        ? (
            await run(() =>
              db.query(
                `SELECT ${COLS} FROM users ${where} ORDER BY created_at, id OFFSET ${start - 1} LIMIT ${count}`,
                args,
              ),
            )
          ).rows
        : [];
      return send(reply, 200, {
        schemas: [LIST],
        totalResults: total,
        startIndex: start,
        itemsPerPage: rows.length,
        Resources: rows.map((r) => userJson(r, base(req))),
      });
    });
    app.get('/scim/v2/Users/:id', async (req, reply) =>
      send(reply, 200, userJson(await load(param(req, 'id')), base(req))),
    );
    app.post('/scim/v2/Users', async (req, reply) => {
      const a = attrsOf((req.body ?? {}) as Obj);
      const userName = a.userName;
      if (!userName || !USERNAME.test(userName))
        throw new ScimError(
          400,
          'userName is required (letters, digits and . _ @ - ; 2 to 61 characters).',
          'invalidValue',
        );
      let id: string;
      try {
        id = (
          await run(() =>
            db.query(
              `INSERT INTO users (username, password_hash, email, external_id, disabled) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
              [
                userName,
                UNUSABLE,
                a.email ?? (userName.includes('@') ? userName.toLowerCase() : null),
                a.externalId ?? null,
                a.active === false,
              ],
            ),
          )
        ).rows[0].id;
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw new ScimError(
            409,
            'A user with that userName or email already exists.',
            'uniqueness',
          );
        throw e;
      }
      await auditWrite(db, {
        actor: 'scim',
        actorType: 'scim',
        action: 'scim.user_created',
        target: userName,
        req,
      });
      return send(reply, 201, userJson(await load(id), base(req)));
    });
    app.put('/scim/v2/Users/:id', async (req, reply) => {
      const r = await load(param(req, 'id'));
      guard(r);
      const a = attrsOf((req.body ?? {}) as Obj);
      if (a.userName === undefined)
        throw new ScimError(400, 'userName is required.', 'invalidValue');
      await apply(r.id, {
        ...a,
        externalId: a.externalId ?? null,
        email: a.email ?? null,
        active: a.active ?? true,
      });
      await auditWrite(db, {
        actor: 'scim',
        actorType: 'scim',
        action: 'scim.user_updated',
        target: r.username,
        req,
      });
      return send(reply, 200, userJson(await load(r.id), base(req)));
    });
    app.patch('/scim/v2/Users/:id', async (req, reply) => {
      const r = await load(param(req, 'id'));
      guard(r);
      const body = (req.body ?? {}) as Obj;
      if (body.schemas && !body.schemas.includes(PATCH))
        throw new ScimError(400, 'Not a PatchOp message.', 'invalidSyntax');
      await apply(r.id, attrsOf(flattenPatch(body)));
      await auditWrite(db, {
        actor: 'scim',
        actorType: 'scim',
        action: 'scim.user_updated',
        target: r.username,
        req,
      });
      return send(reply, 200, userJson(await load(r.id), base(req)));
    });
    app.delete('/scim/v2/Users/:id', async (req, reply) => {
      const r = await load(param(req, 'id'));
      guard(r);
      await run(() => db.query('DELETE FROM users WHERE id = $1', [r.id]));
      await auditWrite(db, {
        actor: 'scim',
        actorType: 'scim',
        action: 'scim.user_deleted',
        target: r.username,
        req,
      });
      return reply.code(204).header('cache-control', 'no-store').send();
    });

    // ---- groups: one per team and role ----
    const gid = (slug: string, role: string) => `${slug}:${role}`;
    const parseGid = async (id: string): Promise<{ org: ScimOrg; role: string } | null> => {
      const m = /^(.+):([a-z0-9][a-z0-9-]{0,39})$/.exec(id);
      if (!m) return null;
      const org = (await run(() => db.query('SELECT id, slug FROM orgs WHERE slug = $1', [m[1]])))
        .rows[0];
      if (!org) return null;
      const role = (
        await run(() =>
          db.query('SELECT 1 FROM roles WHERE org_id = $1 AND slug = $2', [org.id, m[2]]),
        )
      ).rowCount; // the team's own roles count too
      return role ? { org, role: m[2] } : null;
    };
    const groupJson = async (org: ScimOrg, role: string, b: string): Promise<Obj> => {
      const mem = (
        await run(() =>
          db.query(
            `SELECT u.id, u.username FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role = $2 AND NOT u.superadmin ORDER BY u.username`,
            [org.id, role],
          ),
        )
      ).rows;
      return {
        schemas: [G_SCHEMA],
        id: gid(org.slug, role),
        displayName: gid(org.slug, role),
        members: mem.map((x) => ({ value: x.id, display: x.username })),
        meta: { resourceType: 'Group', location: `${b}/scim/v2/Groups/${gid(org.slug, role)}` },
      };
    };
    /** Sets the members the SCIM source holds for this team and role. Roles an admin gave manually are not overridden. */
    const setMembers = async (
      req: FastifyRequest,
      g: { org: ScimOrg; role: string },
      ids: string[],
      mode: 'replace' | 'add' | 'remove',
    ) => {
      const valid = ids.filter(isUuid);
      await run(async () => {
        const ok = valid.length
          ? (
              await db.query('SELECT id FROM users WHERE id = ANY($1::uuid[]) AND NOT superadmin', [
                valid,
              ])
            ).rows.map((r) => r.id as string)
          : [];
        if (mode === 'replace')
          await db.query(
            `DELETE FROM org_members WHERE org_id = $1 AND role = $2 AND source = 'scim' AND user_id <> ALL($3::uuid[])`,
            [g.org.id, g.role, ok],
          );
        if (mode === 'remove')
          await db.query(
            `DELETE FROM org_members WHERE org_id = $1 AND role = $2 AND source = 'scim' AND user_id = ANY($3::uuid[])`,
            [g.org.id, g.role, ok],
          );
        else
          for (const id of ok)
            await db.query(
              `INSERT INTO org_members (org_id, user_id, role, source) VALUES ($1,$2,$3,'scim') ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role WHERE org_members.source = 'scim'`,
              [g.org.id, id, g.role],
            );
      });
      await auditWrite(db, {
        actor: 'scim',
        actorType: 'scim',
        action: 'scim.group_members',
        target: `${g.org.slug}:${g.role}`,
        detail: `${mode} ${valid.length} member${valid.length === 1 ? '' : 's'}`,
        req,
      });
    };
    const memberIds = (v: unknown): string[] =>
      (Array.isArray(v) ? v : v ? [v] : []).map((m: Obj) => String(m?.value ?? '')).filter(Boolean);
    const need = async (id: string) => {
      const g = await parseGid(id);
      if (!g)
        throw new ScimError(
          404,
          'Group not found. Groups are named <team-slug>:<role> (admin, viewer or one of the team’s own roles) and the team and role must exist.',
        );
      return g;
    };

    app.get('/scim/v2/Groups', async (req, reply) => {
      const q = req.query as Record<string, string>;
      const f = parseFilter(q.filter, { displayname: 'displayName' });
      const orgs = (
        await run(() =>
          db.query(
            'SELECT o.id, o.slug, r.slug AS role FROM orgs o JOIN roles r ON r.org_id = o.id ORDER BY o.slug, r.builtin DESC, r.slug',
          ),
        )
      ).rows;
      let all = orgs.map((o) => ({ o, r: o.role as string }));
      if (f) all = all.filter((x) => gid(x.o.slug, x.r) === f.val);
      const start = Math.min(1_000_000_000, Math.max(1, Math.floor(Number(q.startIndex)) || 1)),
        count = Math.min(200, Math.max(0, Math.floor(Number(q.count ?? 100)) || 0));
      const page = all.slice(start - 1, start - 1 + count);
      return send(reply, 200, {
        schemas: [LIST],
        totalResults: all.length,
        startIndex: start,
        itemsPerPage: page.length,
        Resources: await Promise.all(page.map((x) => groupJson(x.o, x.r, base(req)))),
      });
    });
    app.get('/scim/v2/Groups/:id', async (req, reply) => {
      const g = await need(param(req, 'id'));
      return send(reply, 200, await groupJson(g.org, g.role, base(req)));
    });
    app.post('/scim/v2/Groups', async (req, reply) => {
      const b = (req.body ?? {}) as Obj;
      const g = await need(String(b.displayName ?? ''));
      await setMembers(req, g, memberIds(b.members), 'add');
      return send(reply, 201, await groupJson(g.org, g.role, base(req)));
    });
    app.put('/scim/v2/Groups/:id', async (req, reply) => {
      const g = await need(param(req, 'id'));
      await setMembers(req, g, memberIds((req.body as Obj)?.members), 'replace');
      return send(reply, 200, await groupJson(g.org, g.role, base(req)));
    });
    app.patch('/scim/v2/Groups/:id', async (req, reply) => {
      const g = await need(param(req, 'id'));
      const body = (req.body ?? {}) as Obj;
      const ops = body.Operations ?? body.operations;
      if (!Array.isArray(ops))
        throw new ScimError(400, 'A PATCH needs Operations.', 'invalidSyntax');
      for (const op of ops) {
        const kind = String(op.op ?? '').toLowerCase();
        const path = String(op.path ?? '');
        if (!path.startsWith('members') && path !== '') continue; // renaming a group is not supported: the name is the team and role
        if (kind === 'remove') {
          const m = /^members\[\s*value\s+eq\s+["']([^"']+)["']\s*\]$/i.exec(path);
          if (m) await setMembers(req, g, [m[1]], 'remove');
          else if (path === 'members' && op.value)
            await setMembers(req, g, memberIds(op.value), 'remove');
          else if (path === 'members') await setMembers(req, g, [], 'replace');
          // A filter we cannot read must not fall through to "remove everyone".
          else throw new ScimError(400, `Cannot read the path "${path}".`, 'invalidPath');
        } else
          await setMembers(
            req,
            g,
            memberIds(path ? op.value : op.value?.members),
            kind === 'replace' ? 'replace' : 'add',
          );
      }
      return send(reply, 200, await groupJson(g.org, g.role, base(req)));
    });
    app.delete('/scim/v2/Groups/:id', async (req, reply) => {
      const g = await need(param(req, 'id'));
      await setMembers(req, g, [], 'replace');
      return reply.code(204).send();
    });
  });
}

/** Token management for site administrators: Settings → SCIM. */
export function registerScimAdmin(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const show = async (req: FastifyRequest, reply: FastifyReply, fresh?: string) => {
    const u = U(req);
    if (!u.superadmin) return reply.code(403).send('Only site administrators manage provisioning.');
    const rows = (
      await asSystem(() =>
        db.query(
          'SELECT id, name, created_by, created_at, last_used, revoked FROM scim_tokens ORDER BY created_at DESC',
        ),
      )
    ).rows;
    const base = `${req.protocol}://${req.headers.host}`;
    return page(
      reply,
      layout(
        'SCIM provisioning',
        u,
        '/settings',
        html`
      <div class="head"><div><h1>SCIM provisioning</h1><div class="sub">Let your identity provider (Okta, Entra ID, OneLogin, Keycloak) create, update and deactivate people and put them in teams.</div></div></div>
      ${fresh ? html`<div class="card"><h2>New token</h2><p>Copy it now. It is shown once.</p><pre class="mono" data-copy="the token" style="user-select:all;white-space:pre-wrap;word-break:break-all">${fresh}</pre></div>` : ''}
      <div class="card"><h2>Connect your provider</h2><p>Base URL: <span class="mono" data-copy-inline="the base URL" style="user-select:all">${base}/scim/v2</span>. Authentication: bearer token. Users are matched by <span class="mono">userName</span>. Teams are groups named <span class="mono">&lt;team-slug&gt;:admin</span> or <span class="mono">&lt;team-slug&gt;:viewer</span>.</p>
        <form method="post" action="/scim/tokens" class="inl"><input type="text" name="name" placeholder="Name, for example Okta" maxlength="80" aria-label="Token name" required> <button class="pri">Create token</button></form></div>
      <div class="card flush">${
        rows.length
          ? html`<table class="tbl"><thead><tr><th style="padding-left:18px">Token</th><th>Created</th><th>Last used</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
        ${rows.map(
          (
            r,
          ) => html`<tr><td style="padding-left:18px">${r.name}${r.revoked ? html` <span class="badge muted">Revoked</span>` : ''}</td><td>${when(r.created_at)} <span class="mut">by ${r.created_by}</span></td><td>${r.last_used ? when(r.last_used) : html`<span class="mut">never</span>`}</td>
          <td>${r.revoked ? '' : html`<form class="inline" method="post" action="/scim/tokens/${r.id}/revoke"><button class="sm dng">Revoke</button></form>`}</td></tr>`,
        )}</tbody></table>`
          : html`<div class="empty"><b>No tokens yet</b>Create one to connect a provider.</div>`
      }</div>`,
      ).toString(),
    );
  };
  ui.get('/scim', (req, reply) => show(req, reply));
  ui.post('/scim/tokens', async (req, reply) => {
    if (!U(req).superadmin)
      return reply.code(403).send('Only site administrators manage provisioning.');
    const name = String((req.body as Input).name ?? '').trim();
    const token = await createScimToken(db, name, U(req).name);
    await auditWrite(db, { actor: U(req).name, action: 'scim.token_created', target: name, req });
    return show(req, reply, token);
  });
  ui.post('/scim/tokens/:id/revoke', async (req, reply) => {
    const id = param(req, 'id');
    if (U(req).superadmin && isUuid(id)) {
      await asSystem(() => db.query('UPDATE scim_tokens SET revoked = true WHERE id = $1', [id]));
      await auditWrite(db, { actor: U(req).name, action: 'scim.token_revoked', req });
    }
    return reply.redirect('/scim');
  });
}
void esc;
