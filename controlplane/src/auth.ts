import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config';
import type { Db } from './db';
import { hasInitialPassword } from './firstrun';
import type { AgentRow } from './ingest';
import { allOrgs, loginWithPassword, principalForSession, type Principal } from './users';
import { asSystem } from './db';
import { BUILTIN, normalize } from './permissions';
import { RateLimiter, limited } from './ratelimit';

/** Password sign-ins over HTTP Basic, per client address: each one costs a scrypt run, so a flood of wrong ones must not be free. */
const basicSignIns = new RateLimiter(60);

export type Role = string; // the slug of one of the team's roles: 'admin', 'viewer' or a role the team made
/** The signed-in person as the pages see them: their role is the role in the active org. */
export interface User {
  name: string;
  role: Role;
  roleName?: string;
  /** What the role allows (see permissions.ts). Site administrators hold everything. */
  perms: Set<string>;
  superadmin?: boolean;
  userId: string | null;
  orgId: string;
  orgSlug: string;
  orgName: string;
  orgs: { id: string; slug: string; name: string; role: Role }[];
  /** Still the password the first start generated: the interface asks for a new one. */
  initialPassword?: boolean;
  groups?: string[] | null; // limited to these groups of checks in the active team; null or absent = everything the role allows
  /** Set on a request for a page that keeps itself up to date: what the page stands for (see pulse.ts). */
  pulse?: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
    agent?: AgentRow & { name_auto: boolean; org_slug: string };
  }
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const newToken = () => 'syn_' + randomBytes(32).toString('base64url');

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export const safeEq = safeEqual;
export const COOKIE_SESSION = 'cs_session';
export const COOKIE_ORG = 'cs_org';

export function readCookie(req: FastifyRequest, name: string): string {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

export function cookieHeader(
  cfg: Config,
  name: string,
  value: string,
  maxAgeSecs?: number,
  overHttps = false,
): string {
  // Secure when the server is configured for https, and also when this very request came in over https (behind a proxy this trusts), so a
  // missing PUBLIC_URL does not leave the session cookie able to travel in the clear.
  const secure = overHttps || cfg.publicUrl.startsWith('https://') ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax${secure}${maxAgeSecs === undefined ? '' : `; Max-Age=${maxAgeSecs}`}`;
}

/**
 * Works out who is calling and which org they are looking at.
 * Returns the user, or null (and replies) when the request is not allowed.
 */
export async function authenticateUi(
  cfg: Config,
  db: Db,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<User | null> {
  let who: Principal | null = null;

  if (cfg.authMode === 'header') {
    // Behind an authenticating reverse proxy (oauth2-proxy, Authelia, Cloudflare Access...). Anyone
    // who can reach
    // this port could send the user headers themselves, so only trust them alongside the proxy's
    // shared secret.
    const secret = req.headers['x-proxy-secret'];
    if (!cfg.proxySecret || typeof secret !== 'string' || !safeEqual(secret, cfg.proxySecret)) {
      reply
        .code(401)
        .send('Not authenticated: this request did not come through the sign-on proxy.');
      return null;
    }
    const name = req.headers[cfg.headerUser];
    if (typeof name !== 'string' || !name) {
      reply.code(401).send('Not authenticated: the reverse proxy did not send a user header.');
      return null;
    }
    const raw = req.headers[cfg.headerGroups];
    const groups = (Array.isArray(raw) ? raw.join(',') : (raw ?? ''))
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    const everywhere = groups.includes(cfg.adminGroup)
      ? 'admin'
      : (!cfg.viewerGroup && !cfg.teamGroupPrefix) || groups.includes(cfg.viewerGroup)
        ? 'viewer'
        : null;
    const perTeam = cfg.teamGroupPrefix
      ? teamRolesFromGroups(groups, cfg.teamGroupPrefix)
      : new Map<string, Role>();
    if (!everywhere && !perTeam.size) {
      reply.code(403).send('Your account is not in a group allowed to use this application.');
      return null;
    }
    const every = await allOrgs(db, everywhere ?? 'viewer');
    // A site-wide role applies to every team; a team group can raise it for one team (never lowers
    // an admin).
    const orgs = everywhere
      ? every.map((o) => ({
          ...o,
          role:
            everywhere === 'admin' || perTeam.get(o.slug) !== 'admin' ? o.role : ('admin' as Role),
        }))
      : every.filter((o) => perTeam.has(o.slug)).map((o) => ({ ...o, role: perTeam.get(o.slug)! }));
    who = { name, userId: null, superadmin: everywhere === 'admin', orgs };
  } else {
    const sid = readCookie(req, COOKIE_SESSION);
    if (sid) who = await principalForSession(db, sid);
    const h = req.headers.authorization;
    if (!who && h?.startsWith('Basic ')) {
      const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
      const p = rest.join(':');
      if (cfg.adminPassword && safeEqual(u, cfg.adminUser) && safeEqual(p, cfg.adminPassword))
        who = { name: u, userId: null, superadmin: true, orgs: await allOrgs(db, 'admin') };
      else if (
        cfg.viewerPassword &&
        safeEqual(u, cfg.viewerUser) &&
        safeEqual(p, cfg.viewerPassword)
      )
        who = { name: u, userId: null, superadmin: false, orgs: await allOrgs(db, 'viewer') };
      else {
        if (limited(basicSignIns, `basic:${req.ip}`, reply)) return null;
        who = await loginWithPassword(db, u, p);
        // the limit is for wrong passwords: a script that signs in correctly on every call is not what it is guarding against
        if (who) basicSignIns.refund(`basic:${req.ip}`);
      }
      // A password alone is not enough for someone with two-factor sign-in: scripts use API tokens.
      if (
        who &&
        (
          await db.query('SELECT 1 FROM users WHERE lower(username) = lower($1) AND totp_enabled', [
            u,
          ])
        ).rowCount
      )
        who = null;
    }
    if (!who) {
      const wantsPage =
        req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html') && !h;
      if (wantsPage) {
        reply.redirect('/login');
        return null;
      }
      reply
        .code(401)
        .header('www-authenticate', 'Basic realm="Synthetic monitoring", charset="UTF-8"')
        .send('Authentication required');
      return null;
    }
  }

  if (!who.orgs.length) {
    reply
      .code(403)
      .type('text/plain')
      .send('Your account is not a member of any organization yet. Ask an admin to add you.');
    return null;
  }
  const want = readCookie(req, COOKIE_ORG);
  const org =
    who.orgs.find((o) => o.slug === want) ?? who.orgs.find((o) => o.slug === 'main') ?? who.orgs[0];
  let groups: string[] | null = null;
  if (who.userId) {
    const g = (
      await db.query(
        'SELECT group_name FROM member_groups WHERE org_id = $1 AND user_id = $2 ORDER BY group_name',
        [org.id, who.userId],
      )
    ).rows;
    if (g.length) groups = g.map((r) => r.group_name as string);
  }
  const { perms, roleName } = await permsFor(db, org.id, org.role, who.superadmin);
  return {
    name: who.name,
    userId: who.userId,
    role: org.role,
    roleName,
    perms,
    superadmin: who.superadmin,
    orgId: org.id,
    orgSlug: org.slug,
    orgName: org.name,
    orgs: who.orgs,
    groups,
    initialPassword: who.userId ? await hasInitialPassword(db, who.userId) : false,
  };
}

/** What a person's role in a team allows. A site administrator holds everything; a role that no longer exists allows reading only. */
export async function permsFor(
  db: Db,
  orgId: string,
  slug: string,
  superadmin?: boolean,
): Promise<{ perms: Set<string>; roleName: string }> {
  if (superadmin) return { perms: new Set(['*']), roleName: 'Site administrator' };
  const r = (
    await asSystem(() =>
      db.query('SELECT name, permissions FROM roles WHERE org_id = $1 AND slug = $2', [
        orgId,
        slug,
      ]),
    )
  ).rows[0];
  if (r)
    return { perms: new Set(normalize(r.permissions as string[])), roleName: r.name as string };
  return { perms: new Set(BUILTIN.viewer.perms), roleName: slug };
}

/**
 * Single sign-on groups to per-team roles: `<prefix><team-slug>:admin` and
 * `<prefix><team-slug>:viewer`.
 * If a person has both for one team, admin wins. Anything else is ignored.
 */
export function teamRolesFromGroups(groups: string[], prefix: string): Map<string, Role> {
  const out = new Map<string, Role>();
  for (const g of groups) {
    if (!prefix || !g.startsWith(prefix)) continue;
    const m = /^(.+):([a-z0-9][a-z0-9-]{0,39})$/.exec(g.slice(prefix.length));
    if (!m) continue;
    if (m[2] === 'admin' || !out.has(m[1])) out.set(m[1], m[2]); // admin wins; a role the team does not have is ignored where it is applied
  }
  return out;
}

/** Blocks cross-site form posts (browsers resend Basic credentials automatically). */
export function sameOrigin(req: FastifyRequest): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== 'null') {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  } else if (origin === 'null') return false;
  return true;
}
