import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import type { Db } from './db';
import { formFoot, settingsTabs } from './pages.kit';
import {
  AREAS,
  ALL_KEYS,
  BUILTIN,
  RESERVED_SLUGS,
  TEMPLATES,
  can,
  canGrant,
  normalize,
  slugOf,
} from './permissions';
import { html, layout, raw, when, type Raw, type Input } from './views';
import { param } from './input';

type RoleRow = {
  slug: string;
  name: string;
  description: string;
  permissions: string[];
  builtin: boolean;
  people: number;
  updated_at: Date;
  created_by: string | null;
};

const ACTIONS = [
  ['view', 'See'],
  ['run', 'Run'],
  ['ack', 'Acknowledge'],
  ['edit', 'Change'],
  ['delete', 'Delete'],
] as const;
const summary = (r: { permissions: string[] }) =>
  r.permissions.includes('*')
    ? 'Everything'
    : `${r.permissions.length} of ${ALL_KEYS.length} permissions`;

/** The matrix of what a role may do. Anything the person editing does not hold themselves is shown but cannot be ticked. */
function matrix(u: User, granted: string[], locked: boolean): Raw {
  const everything = granted.includes('*');
  const on = (k: string) => everything || granted.includes(k);
  return html`<div class="permwrap"><table class="perms"><thead><tr><th>Area</th>${ACTIONS.map(([, l]) => html`<th>${l}</th>`)}</tr></thead><tbody>
    ${AREAS.map(
      (
        a,
      ) => html`<tr data-area="${a.id}"><th scope="row"><div>${a.label}</div><small class="mut">${a.hint}</small></th>
      ${ACTIONS.map(([act]) => {
        const d = a.perms.find((x) => x.action === act);
        if (!d) return html`<td class="na" aria-hidden="true"></td>`;
        const off = locked || !can(u, d.key);
        return html`<td><input type="checkbox" name="perm" value="${d.key}" data-action="${act}" id="p-${d.key}" ${on(d.key) ? raw('checked') : ''} ${off ? raw('disabled') : ''}
          aria-label="${a.label}: ${d.label}" title="${d.hint}${!locked && off ? ' (you do not hold this yourself, so you cannot give it)' : ''}"></td>`;
      })}</tr>`,
    )}</tbody></table></div>`;
}

function formPage(
  u: User,
  o: {
    role?: RoleRow;
    seed?: { name: string; description: string; perms: string[] };
    err?: string;
  },
): string {
  const r = o.role,
    built = !!r?.builtin;
  const seed =
    o.seed ??
    (r
      ? { name: r.name, description: r.description, perms: r.permissions }
      : { name: '', description: '', perms: ['checks.view'] });
  const title = !r ? 'New role' : built ? `${r.name} role` : `Edit ${r.name}`;
  return layout(
    title,
    u,
    '/settings/roles',
    html`
    <div class="head"><div><h1>${title}</h1><div class="sub">${built ? 'Built-in roles are the same in every team and cannot be changed. Create a role of your own to choose exactly what people can do.' : r ? 'Tick what people with this role may do. A change applies to everyone who holds the role on their next page load.' : 'Tick what people with this role may do. Start from a template or from nothing.'}</div></div>
      <a class="btn" href="/settings/roles">All roles</a></div>
    ${o.err ? html`<div class="err" role="alert">${o.err}</div>` : ''}
    <form method="post" action="${r ? `/settings/roles/${r.slug}` : '/settings/roles'}" class="card" id="roleform">
      <div class="row"><div><label>Name</label><input type="text" name="name" value="${seed.name}" required maxlength="60" ${built ? raw('disabled') : ''} placeholder="On-call engineer"></div>
        <div><label>Description <small>(shown next to the role)</small></label><input type="text" name="description" value="${seed.description}" maxlength="200" ${built ? raw('disabled') : ''}></div></div>
      ${!r ? html`<p class="mut" style="margin:8px 0 4px">Start from: ${TEMPLATES.map((t) => html`<a class="chip" href="/settings/roles/new?from=${t.slug}">${t.name}</a> `)}<a class="chip" href="/settings/roles/new?from=viewer">Viewer</a> <a class="chip" href="/settings/roles/new">Nothing</a></p>` : ''}
      <h2 style="margin-top:14px">What this role can do</h2>
      <p class="mut">Changing something needs seeing it, so ticking <b>Change</b> also ticks <b>See</b>. A role can only give permissions its creator holds.</p>
      ${matrix(u, seed.perms, built)}
      ${built ? html`<p style="margin-top:14px"><a class="btn" href="/settings/roles">Back</a></p>` : formFoot({ cancel: '/settings/roles', save: r ? 'Save role' : 'Create role' })}
    </form>
    <script src="/assets/roles.js" defer></script>`,
  );
}

function listPage(u: User, roles: RoleRow[], flash: { ok?: string; err?: string }): string {
  const edit = can(u, 'roles.edit');
  return layout(
    'Roles', // one level below Settings, so the top bar gives the way back
    u,
    '/settings/roles',
    html`
    <h1>Settings</h1>${settingsTabs(u, 'roles')}
    ${flash.ok ? html`<div class="note" role="status">${flash.ok}</div>` : ''}${flash.err ? html`<div class="err" role="alert">${flash.err}</div>` : ''}
    <div class="card"><div class="card-h"><h2>Roles</h2>${edit ? html`<a class="btn pri sm" href="/settings/roles/new">New role</a>` : ''}</div>
    <p class="mut">A role is a named set of permissions. Give each person the role that fits their work. Admin and Viewer are built in; make your own for anything in between.</p>
    <table><thead><tr><th>Role</th><th>Can do</th><th>People</th><th>Last changed</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
      ${roles.map(
        (
          r,
        ) => html`<tr><td><b>${r.name}</b> ${r.builtin ? html`<span class="chip">Built in</span>` : ''}<div class="mut">${r.description}</div></td>
        <td>${summary(r)}</td><td>${r.people}</td><td class="mut">${r.builtin ? '' : when(r.updated_at)}${r.created_by && !r.builtin ? html` <span class="mut">by ${r.created_by}</span>` : ''}</td>
        <td><div class="inl"><a class="btn sm" href="/settings/roles/${r.slug}">${r.builtin || !edit ? 'View' : 'Edit'}</a>
          ${
            edit && !r.builtin
              ? html`<a class="btn sm" href="/settings/roles/new?from=${r.slug}" title="Start a new role from this one">Copy</a>
          <a class="btn sm dng" href="/settings/roles/${r.slug}/delete">Delete</a>`
              : ''
          }</div></td></tr>`,
      )}</tbody></table></div>`,
  );
}

function deletePage(u: User, r: RoleRow, others: RoleRow[], err?: string): string {
  return layout(
    `Delete ${r.name}`,
    u,
    '/settings/roles',
    html`
    <div class="head"><div><h1>Delete ${r.name}</h1><div class="sub">This cannot be undone. The audit log keeps what the role could do.</div></div></div>
    ${err ? html`<div class="err" role="alert">${err}</div>` : ''}
    <form method="post" action="/settings/roles/${r.slug}/delete" class="card">
      ${
        r.people
          ? html`<p>${r.people} ${r.people === 1 ? 'person has' : 'people have'} this role. Choose the role they get instead.</p>
        <label>Move them to <select name="move_to" required>${others.map((o) => html`<option value="${o.slug}" ${o.slug === 'viewer' ? raw('selected') : ''}>${o.name}</option>`)}</select></label>`
          : html`<p>Nobody has this role.</p>`
      }
      <div style="margin-top:12px"><button class="pri dng">Delete role</button> <a class="btn" href="/settings/roles">Cancel</a></div>
    </form>`,
  );
}

export function registerRoles(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const list = async (org: string): Promise<RoleRow[]> =>
    (
      await db.query(
        `SELECT r.slug, r.name, r.description, r.permissions, r.builtin, r.updated_at, r.created_by,
            (SELECT count(*) FROM org_members m WHERE m.org_id = r.org_id AND m.role = r.slug)::int AS people
     FROM roles r WHERE r.org_id = $1 ORDER BY r.builtin DESC, r.name`,
        [org],
      )
    ).rows as RoleRow[];
  const one = async (org: string, slug: string) => (await list(org)).find((r) => r.slug === slug);
  const perms = (b: Input) =>
    normalize(([] as string[]).concat((b.perm as string | string[] | undefined) ?? []).map(String));
  const flash = (req: FastifyRequest) => {
    const q = req.query as Input;
    return { ok: q.ok ? String(q.ok) : undefined, err: q.err ? String(q.err) : undefined };
  };

  ui.get('/settings/roles', async (req, reply) =>
    page(reply, listPage(U(req), await list(U(req).orgId), flash(req))),
  );

  ui.get('/settings/roles/new', async (req, reply) => {
    const from = String((req.query as Input).from ?? '');
    const roles = await list(U(req).orgId);
    const src = roles.find((r) => r.slug === from);
    const tpl = TEMPLATES.find((t) => t.slug === from);
    const seed = src
      ? {
          name: src.builtin ? '' : `${src.name} copy`,
          description: src.description,
          perms: src.permissions.includes('*') ? [] : src.permissions,
        }
      : tpl
        ? { name: tpl.name, description: tpl.description, perms: tpl.perms }
        : undefined;
    return page(reply, formPage(U(req), { seed }));
  });

  ui.get('/settings/roles/:id', async (req, reply) => {
    const r = await one(U(req).orgId, param(req, 'id'));
    if (!r) return reply.redirect('/settings/roles?err=' + encodeURIComponent('No such role.'));
    return page(reply, formPage(U(req), { role: r }));
  });

  /** Checks shared by create and update. A person cannot hand out what they do not hold, and the admin role stays the only way to hold everything. */
  const validate = async (
    req: FastifyRequest,
    existing?: RoleRow,
  ): Promise<
    | { name: string; description: string; perms: string[] }
    | { err: string; seed: { name: string; description: string; perms: string[] } }
  > => {
    const b = req.body as Input;
    const name = String(b.name ?? '')
        .trim()
        .replace(/\s+/g, ' '),
      description = String(b.description ?? '')
        .trim()
        .slice(0, 200),
      p = perms(b);
    const seed = { name, description, perms: p };
    if (!name) return { err: 'Give the role a name.', seed };
    if (name.length > 60) return { err: 'Role names are at most 60 characters.', seed };
    if (!p.length)
      return {
        err: 'Tick at least one permission, or the role could not even see the checks.',
        seed,
      };
    if (!canGrant(U(req), p))
      return {
        err: 'A role cannot give more than you can do yourself. Untick what is greyed out.',
        seed,
      };
    const slug = existing?.slug ?? slugOf(name);
    if (!slug) return { err: 'Use letters or digits in the name.', seed };
    if (!existing && (RESERVED_SLUGS.has(slug) || BUILTIN[slug]))
      return { err: `“${name}” is reserved. Pick another name.`, seed };
    const taken = (
      await db.query(
        'SELECT 1 FROM roles WHERE org_id = $1 AND (lower(name) = lower($2) OR slug = $3) AND ($4::text IS NULL OR slug <> $4)',
        [U(req).orgId, name, slug, existing?.slug ?? null],
      )
    ).rowCount;
    if (taken) return { err: 'A role with that name already exists.', seed };
    return { name, description, perms: p };
  };

  ui.post('/settings/roles', async (req, reply) => {
    const v = await validate(req);
    if ('err' in v) return page(reply.code(400), formPage(U(req), { err: v.err, seed: v.seed }));
    const slug = slugOf(v.name);
    await db.query(
      'INSERT INTO roles (org_id, slug, name, description, permissions, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [U(req).orgId, slug, v.name, v.description, v.perms, U(req).name],
    );
    return reply.redirect(`/settings/roles?ok=${encodeURIComponent(`Role “${v.name}” created.`)}`);
  });

  ui.post('/settings/roles/:id', async (req, reply) => {
    const r = await one(U(req).orgId, param(req, 'id'));
    if (!r) return reply.redirect('/settings/roles?err=' + encodeURIComponent('No such role.'));
    if (r.builtin)
      return reply.redirect(
        '/settings/roles?err=' +
          encodeURIComponent(
            'Built-in roles cannot be changed. Create a role of your own instead.',
          ),
      );
    if (!canGrant(U(req), r.permissions))
      return reply.redirect(
        '/settings/roles?err=' +
          encodeURIComponent('That role can do more than you can, so you cannot change it.'),
      );
    const v = await validate(req, r);
    if ('err' in v)
      return page(reply.code(400), formPage(U(req), { role: r, err: v.err, seed: v.seed }));
    await db.query(
      'UPDATE roles SET name = $3, description = $4, permissions = $5, updated_at = now() WHERE org_id = $1 AND slug = $2',
      [U(req).orgId, r.slug, v.name, v.description, v.perms],
    );
    return reply.redirect(`/settings/roles?ok=${encodeURIComponent(`Role “${v.name}” saved.`)}`);
  });

  ui.get('/settings/roles/:id/delete', async (req, reply) => {
    const roles = await list(U(req).orgId);
    const r = roles.find((x) => x.slug === param(req, 'id'));
    if (!r || r.builtin)
      return reply.redirect(
        '/settings/roles?err=' +
          encodeURIComponent(r ? 'Built-in roles cannot be deleted.' : 'No such role.'),
      );
    return page(
      reply,
      deletePage(
        U(req),
        r,
        roles.filter((x) => x.slug !== r.slug && canGrant(U(req), x.permissions)),
      ),
    );
  });

  ui.post('/settings/roles/:id/delete', async (req, reply) => {
    const roles = await list(U(req).orgId);
    const r = roles.find((x) => x.slug === param(req, 'id'));
    if (!r || r.builtin)
      return reply.redirect(
        '/settings/roles?err=' +
          encodeURIComponent(r ? 'Built-in roles cannot be deleted.' : 'No such role.'),
      );
    if (!canGrant(U(req), r.permissions))
      return reply.redirect(
        '/settings/roles?err=' +
          encodeURIComponent('That role can do more than you can, so you cannot delete it.'),
      );
    const others = roles.filter((x) => x.slug !== r.slug && canGrant(U(req), x.permissions));
    const to = String((req.body as Input).move_to ?? '');
    if (r.people) {
      const target = others.find((x) => x.slug === to);
      if (!target)
        return page(
          reply.code(400),
          deletePage(U(req), r, others, 'Choose the role these people get instead.'),
        );
      await db.query('UPDATE org_members SET role = $3 WHERE org_id = $1 AND role = $2', [
        U(req).orgId,
        r.slug,
        target.slug,
      ]);
    }
    await db.query('DELETE FROM roles WHERE org_id = $1 AND slug = $2', [U(req).orgId, r.slug]);
    return reply.redirect(
      `/settings/roles?ok=${encodeURIComponent(`Role “${r.name}” deleted${r.people ? `; ${r.people} ${r.people === 1 ? 'person' : 'people'} moved` : ''}.`)}`,
    );
  });
}
