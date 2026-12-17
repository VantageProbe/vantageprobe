/* eslint-disable @typescript-eslint/no-explicit-any */
import { baseUrlFor } from './config';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sha256, type User } from './auth';
import type { Config } from './config';
import type { Db } from './db';
import { html, layout, APP_NAME } from './views';
import { hashPassword } from './users';
import { setSsoLabel } from './accountpages';

import { canGrant } from './permissions';
import { randomBytes } from 'node:crypto';
import { emailReady, type Mailer } from './mailer';
import { safeEq } from './auth';
import { decryptSecret, secretsKey } from './secrets';

export const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
export const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{1,60}$/;

// A few wrong passwords from one address for one name pause that pair for a while.
export const WINDOW_MIN = 10,
  MAX_FAILS = 6; // kept in the database, so a restart does not reset it
export const failDb: { db: Db | null } = { db: null };
export const throttled = async (key: string): Promise<boolean> =>
  !!(
    await failDb.db!.query(
      'SELECT 1 FROM login_failures WHERE key = $1 AND n >= $2 AND until > now()',
      [key, MAX_FAILS],
    )
  ).rowCount;
export const noteFail = async (key: string): Promise<void> => {
  await failDb.db!.query(
    `INSERT INTO login_failures (key, n, until) VALUES ($1, 1, now() + make_interval(mins => $2))
  ON CONFLICT (key) DO UPDATE SET n = CASE WHEN login_failures.until > now() THEN login_failures.n + 1 ELSE 1 END, until = now() + make_interval(mins => $2)`,
    [key, WINDOW_MIN],
  );
};
export const clearFails = async (key: string): Promise<void> => {
  await failDb.db!.query('DELETE FROM login_failures WHERE key = $1', [key]);
};

/** The built-in ADMIN_/VIEWER_ credentials also work in the sign-in form: they get a local account on first use. */
export async function envLogin(
  db: Db,
  cfg: Config,
  username: string,
  password: string,
): Promise<string | null> {
  const isAdmin =
    !!cfg.adminPassword && safeEq(username, cfg.adminUser) && safeEq(password, cfg.adminPassword);
  const isViewer =
    !isAdmin &&
    !!cfg.viewerPassword &&
    safeEq(username, cfg.viewerUser) &&
    safeEq(password, cfg.viewerPassword);
  if (!isAdmin && !isViewer) return null;
  const { rows } = await db.query(
    `INSERT INTO users (username, password_hash, superadmin) VALUES ($1,$2,$3)
     ON CONFLICT (username) DO UPDATE SET password_hash = $2, superadmin = $3, disabled = false RETURNING id`,
    [username, await hashPassword(password), isAdmin],
  );
  if (isViewer)
    await db.query(
      `INSERT INTO org_members (org_id, user_id, role) SELECT id, $1, 'viewer' FROM orgs ON CONFLICT DO NOTHING`,
      [rows[0].id],
    );
  await db.query('UPDATE users SET last_login = now() WHERE id = $1', [rows[0].id]);
  return rows[0].id;
}

/** The Settings tab a form posted from belongs to, so saving returns to it. */
export function tabOf(url: string): string {
  const p = url.split('?')[0];
  if (/^\/settings\/users\/[^/]+\/password$/.test(p) || p.startsWith('/settings/members'))
    return 'people';
  if (p.startsWith('/settings/users') || p.startsWith('/settings/orgs')) return 'teams';
  if (p.startsWith('/settings/tokens')) return 'tokens';
  if (
    p.startsWith('/settings/email') ||
    p.startsWith('/settings/password') ||
    p.startsWith('/settings/2fa')
  )
    return 'account';
  if (p.startsWith('/settings/storage')) return 'storage';
  return '';
}

export function makeKit(
  ui: FastifyInstance,
  db: Db,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
  mail?: Mailer,
) {
  failDb.db = db;
  setSsoLabel(cfg.oidcIssuer ? cfg.oidcButton : '');
  const canEmail = emailReady(cfg, mail);
  const U = (req: FastifyRequest): User => req.user!;
  const back = (reply: FastifyReply, kind: 'ok' | 'err', msg: string) => {
    const t = tabOf(reply.request.url);
    return reply.redirect(`/settings?${t ? `tab=${t}&` : ''}${kind}=${encodeURIComponent(msg)}`);
  };

  const totpSecretOf = (userId: string, stored: string): string | null => {
    const k = secretsKey(cfg);
    if (!k) return null;
    try {
      return decryptSecret(k, `totp:${userId}`, stored);
    } catch {
      return null;
    }
  };
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const NO_PASSWORD = 'scrypt$00$00'; // never verifies; the person sets a real one through a link
  async function issueLink(
    userId: string,
    purpose: 'invite' | 'reset',
    base: string,
  ): Promise<{ url: string; hours: number }> {
    const hours = purpose === 'invite' ? 72 : 1;
    const token = randomBytes(32).toString('base64url');
    await db.query('DELETE FROM password_tokens WHERE user_id = $1', [userId]);
    await db.query(
      `INSERT INTO password_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1,$2,$3, now() + make_interval(hours => $4))`,
      [sha256(token), userId, purpose, hours],
    );
    return { url: `${base}/reset/${token}`, hours };
  }
  /** Emails the link when SMTP and PUBLIC_URL are set; otherwise shows it to the admin once so they can pass it on. */
  async function deliverLink(
    req: FastifyRequest,
    reply: FastifyReply,
    who: { id: string; username: string; email: string | null },
    purpose: 'invite' | 'reset',
  ) {
    if (canEmail && who.email) {
      const { url, hours } = await issueLink(who.id, purpose, cfg.publicUrl);
      try {
        await mail!({
          to: who.email,
          subject:
            purpose === 'invite'
              ? `You are invited to ${APP_NAME}`
              : `Set a new password for ${APP_NAME}`,
          text: `${purpose === 'invite' ? `${U(req).name} invited you to ${APP_NAME} (team ${U(req).orgName}).` : `${U(req).name} sent you a link to set a new password for ${APP_NAME}.`}\n\nChoose your password here (the link works once and expires in ${hours} hour${hours === 1 ? '' : 's'}):\n${url}\n\nYour username is ${who.username}.`,
        });
      } catch (e) {
        return back(
          reply,
          'err',
          `Could not send the email: ${(e as Error).message}. The account exists; try again after fixing SMTP_URL.`,
        );
      }
      return back(reply, 'ok', `Email sent to ${who.email}.`);
    }
    const { url, hours } = await issueLink(who.id, purpose, baseUrlFor(cfg, req));
    return page(
      reply,
      layout(
        'Password link',
        U(req),
        '/settings',
        html`<h1>Link for ${who.username}</h1><div class="card">
      <p>${canEmail ? 'This person has no email address on file, so nothing was sent.' : 'Email is not set up (SMTP_URL and PUBLIC_URL), so nothing was sent.'} Give them this link yourself. It works once and expires in ${hours} hour${hours === 1 ? '' : 's'}.</p>
      <pre class="mono" data-copy="the link" style="white-space:pre-wrap;word-break:break-all;user-select:all">${url}</pre><a class="btn pri" href="/settings">Back to settings</a></div>`,
      ),
    );
  }
  // Admins may manage people who belong to no other team; site administrators may manage anyone.
  async function canManage(u: User, uid: string): Promise<boolean> {
    if (u.superadmin) return true;
    const t = (
      await db.query(
        `SELECT us.superadmin, (SELECT count(*) FROM org_members m WHERE m.user_id = us.id AND m.org_id <> $2)::int AS elsewhere,
        EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = us.id AND m.org_id = $2) AS here FROM users us WHERE us.id = $1`,
        [uid, u.orgId],
      )
    ).rows[0];
    return !!t && t.here && !t.superadmin && t.elsewhere === 0;
  }
  // A person's role must exist in this team, and nobody can hand out (or take over) more access
  // than they hold themselves.
  const pickRole = async (
    req: FastifyRequest,
    v: unknown,
  ): Promise<{ slug: string } | { err: string }> => {
    const r = (
      await db.query('SELECT slug, permissions FROM roles WHERE org_id = $1 AND slug = $2', [
        U(req).orgId,
        String(v ?? ''),
      ])
    ).rows[0];
    if (!r) return { err: 'That role does not exist in this team.' };
    if (!canGrant(U(req), r.permissions))
      return { err: 'You cannot give a role that has more access than your own.' };
    return { slug: r.slug };
  };
  const manageable = async (req: FastifyRequest, uid: string): Promise<boolean> => {
    const r = (
      await db.query(
        'SELECT r.permissions FROM org_members m JOIN roles r ON r.org_id = m.org_id AND r.slug = m.role WHERE m.org_id = $1 AND m.user_id = $2',
        [U(req).orgId, uid],
      )
    ).rows[0];
    return !r || canGrant(U(req), r.permissions);
  };
  const tokenRole = (req: FastifyRequest, v: unknown) =>
    v === 'admin' && U(req).perms.has('*') ? 'admin' : 'viewer';
  // ---------- superadmin: teams and everyone ----------
  const needSuper = (req: FastifyRequest, reply: FastifyReply) => {
    if (U(req).superadmin) return true;
    reply.code(403).send('Only a site administrator can do this.');
    return false;
  };
  return {
    ui,
    db,
    cfg,
    page,
    mail,
    canEmail,
    U,
    back,
    totpSecretOf,
    EMAIL,
    NO_PASSWORD,
    issueLink,
    deliverLink,
    canManage,
    pickRole,
    manageable,
    tokenRole,
    needSuper,
  };
}

export type AccountKit = ReturnType<typeof makeKit>;
