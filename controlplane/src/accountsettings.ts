import { APP_NAME, type Input } from './views';
import { secretsPage } from './pages.secrets';
import { settingsPage, type MemberRow, type SiteTeamRow, type SiteUserRow } from './accountpages';

import { can, hasNeed, needFor } from './permissions';
import { asSystem } from './db';
import { storageReport } from './storage';
import { listSecrets, secretsKey, secretsReady } from './secrets';
import { otpauthUri } from './totp';
import type { AccountKit } from './accountkit';
import { isUuid } from './accountkit';
import { param } from './input';

export function registerSettings(kit: AccountKit): void {
  const { ui, db, cfg, page, U, back, totpSecretOf, EMAIL, deliverLink, canManage } = kit;
  // ---------- the Library: tests, variables and secrets are tabs of one place ----------
  ui.get('/library', async (req, reply) => {
    const u = U(req);
    const first = ['/tests', '/variables', '/secrets'].find((h) => hasNeed(u, needFor('GET', h)));
    return reply.redirect(first ?? '/checks');
  });
  ui.get('/secrets', async (req, reply) => {
    const u = U(req),
      q = req.query as Input;
    return page(
      reply,
      secretsPage(u, {
        secrets: await listSecrets(db, u.orgId),
        secretsReady: secretsReady(cfg),
        ok: String(q.ok ?? ''),
        err: String(q.err ?? ''),
      }),
    );
  });
  // ---------- settings: people, teams, password ----------
  ui.get('/settings', async (req, reply) => {
    const u = U(req),
      q = req.query as Input;
    const members = (
      await db.query<MemberRow>(
        `SELECT us.id, us.username, us.email, m.role, us.disabled, us.last_login, us.superadmin,
      (SELECT string_agg(g.group_name, ', ' ORDER BY g.group_name) FROM member_groups g WHERE g.org_id = m.org_id AND g.user_id = us.id) AS groups FROM org_members m JOIN users us ON us.id = m.user_id
      WHERE m.org_id = $1 ORDER BY us.username`,
        [u.orgId],
      )
    ).rows;
    const all = u.superadmin
      ? (
          await db.query<SiteUserRow>(`SELECT us.id, us.username, us.superadmin, us.disabled, us.last_login, us.totp_enabled,
        (SELECT string_agg(o.name || ' (' || m.role || ')', ', ' ORDER BY o.name) FROM org_members m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = us.id) AS memberships
      FROM users us ORDER BY us.username`)
        ).rows
      : [];
    const orgs = u.superadmin
      ? (
          await asSystem(() =>
            db.query<SiteTeamRow>(`SELECT o.slug, o.name, o.created_at, (SELECT count(*) FROM checks c WHERE c.org_id = o.id)::int AS checks,
        (SELECT count(*) FROM agents a WHERE a.org_id = o.id AND NOT a.system)::int AS agents, (SELECT count(*) FROM org_members m WHERE m.org_id = o.id)::int AS members FROM orgs o ORDER BY o.name`),
          )
        ).rows
      : []; // counts every team, so it runs unscoped
    const tokens =
      can(u, 'tokens.view') && !u.groups
        ? (
            await db.query(
              'SELECT id, name, role, created_by, created_at, last_used FROM api_tokens WHERE org_id = $1 ORDER BY created_at DESC',
              [u.orgId],
            )
          ).rows
        : [];
    const roles = (
      await db.query(
        'SELECT slug, name, permissions, builtin FROM roles WHERE org_id = $1 ORDER BY builtin DESC, name',
        [u.orgId],
      )
    ).rows;
    const myEmail = u.userId
      ? (await db.query('SELECT email FROM users WHERE id = $1', [u.userId])).rows[0]?.email
      : null;
    let totp:
      | { enabled: boolean; pending?: { secret: string; uri: string }; ready: boolean }
      | undefined;
    if (u.userId) {
      const t = (
        await db.query('SELECT totp_enabled, totp_secret FROM users WHERE id = $1', [u.userId])
      ).rows[0];
      const pending =
        !t?.totp_enabled && t?.totp_secret && q.setup2fa
          ? totpSecretOf(u.userId, t.totp_secret)
          : null;
      totp = {
        enabled: !!t?.totp_enabled,
        ready: !!secretsKey(cfg),
        pending: pending
          ? { secret: pending, uri: otpauthUri(pending, u.name, APP_NAME) }
          : undefined,
      };
    }
    const storage =
      u.perms.has('*') && !u.groups
        ? await storageReport(db, cfg, !!u.superadmin, u.orgId)
        : undefined;
    return page(
      reply,
      settingsPage(u, {
        totp,
        storage,
        retention: {
          runs: cfg.runRetentionDays,
          evidence: cfg.artifactRetentionDays,
          passed: cfg.artifactKeepPassedDays,
          rollups: cfg.rollupRetentionDays,
          rollupsDaily: cfg.rollupDailyRetentionDays,
        },
        myEmail,
        roles,
        members,
        tokens,
        all,
        orgs,
        ok: String(q.ok ?? ''),
        err: String(q.err ?? ''),
        tab: String(q.tab ?? (q.setup2fa ? 'account' : '')),
      }),
    );
  });

  ui.post('/settings/members/:uid/invite', async (req, reply) => {
    const uid = param(req, 'uid');
    if (!isUuid(uid) || !(await canManage(U(req), uid)))
      return back(reply, 'err', 'You can only send links to people who belong to this team alone.');
    const who = (
      await db.query('SELECT id, username, email, last_login FROM users WHERE id = $1', [uid])
    ).rows[0];
    return deliverLink(req, reply, who, who.last_login ? 'reset' : 'invite');
  });

  ui.post('/settings/email', async (req, reply) => {
    const u = U(req);
    const email = String((req.body as Input).email ?? '').trim();
    if (!u.userId) return back(reply, 'err', 'This sign-in is managed outside the app.');
    if (email && !EMAIL.test(email))
      return back(reply, 'err', 'That email address does not look right.');
    try {
      await db.query('UPDATE users SET email = $2 WHERE id = $1', [u.userId, email || null]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return back(reply, 'err', 'Another account already uses that email.');
      throw e;
    }
    return back(reply, 'ok', email ? 'Email saved.' : 'Email removed.');
  });
}
