import { sha256, COOKIE_SESSION, readCookie } from './auth';
import type { Input } from './views';
import { passwordChanged } from './firstrun';
import { checkPasswordStrength, hashPassword, verifyPassword } from './users';

import type { AccountKit } from './accountkit';
import { isUuid, USERNAME } from './accountkit';
import { param } from './input';

export function registerMembers(kit: AccountKit): void {
  const { ui, db, U, back, EMAIL, NO_PASSWORD, deliverLink, canManage, pickRole, manageable } = kit;
  ui.post('/settings/members/add', async (req, reply) => {
    const b = req.body as Input;
    const r = await db.query('SELECT id FROM users WHERE lower(username) = lower($1)', [
      String(b.username ?? '').trim(),
    ]);
    if (!r.rows[0])
      return back(reply, 'err', 'No account with that username. Use "Create account" to make one.');
    const pick = await pickRole(req, b.role);
    if ('err' in pick) return back(reply, 'err', pick.err);
    if (!(await manageable(req, r.rows[0].id)))
      return back(
        reply,
        'err',
        'That person already has more access than you, so you cannot change their role.',
      );
    await db.query(
      `INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (org_id, user_id) DO UPDATE SET role = $3`,
      [U(req).orgId, r.rows[0].id, pick.slug],
    );
    return back(reply, 'ok', 'Member added.');
  });

  ui.post('/settings/members/create', async (req, reply) => {
    const b = req.body as Input;
    const username = String(b.username ?? '').trim(),
      pw = String(b.password ?? '');
    const email = String(b.email ?? '').trim();
    if (!USERNAME.test(username))
      return back(
        reply,
        'err',
        'Usernames are 2–60 characters: letters, digits, dot, dash, underscore or @.',
      );
    if (email && !EMAIL.test(email))
      return back(reply, 'err', 'That email address does not look right.');
    if (pw) {
      const weak = checkPasswordStrength(pw);
      if (weak) return back(reply, 'err', weak);
    }
    const pick = await pickRole(req, b.role);
    if ('err' in pick) return back(reply, 'err', pick.err);
    let id = '';
    try {
      id = (
        await db.query(
          'INSERT INTO users (username, password_hash, email) VALUES ($1,$2,$3) RETURNING id',
          [username, pw ? await hashPassword(pw) : NO_PASSWORD, email || null],
        )
      ).rows[0].id;
      await db.query('INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,$3)', [
        U(req).orgId,
        id,
        pick.slug,
      ]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return back(
          reply,
          'err',
          'That username or email is already in use. Use "Add existing person" to add someone who already has an account.',
        );
      throw e;
    }
    if (pw) return back(reply, 'ok', `Account ${username} created.`);
    // No password given: they set their own through a one-time link.
    return deliverLink(req, reply, { id, username, email: email || null }, 'invite');
  });

  const adminCount = async (org: string) =>
    Number(
      (
        await db.query(
          `SELECT count(*) AS n FROM org_members WHERE org_id = $1 AND role = 'admin'`,
          [org],
        )
      ).rows[0].n,
    );

  ui.post('/settings/members/:uid/groups', async (req, reply) => {
    const uid = param(req, 'uid');
    if (!isUuid(uid)) return back(reply, 'err', 'No such person.');
    const names = [
      ...new Set(
        String((req.body as Input).groups ?? '')
          .split(',')
          .map((g) => g.trim().slice(0, 60))
          .filter(Boolean),
      ),
    ].slice(0, 50);
    const member = (
      await db.query('SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2', [
        U(req).orgId,
        uid,
      ])
    ).rowCount;
    if (!member) return back(reply, 'err', 'That person is not in this team.');
    await db.query('DELETE FROM member_groups WHERE org_id = $1 AND user_id = $2', [
      U(req).orgId,
      uid,
    ]);
    for (const g of names)
      await db.query('INSERT INTO member_groups (org_id, user_id, group_name) VALUES ($1,$2,$3)', [
        U(req).orgId,
        uid,
        g,
      ]);
    return back(
      reply,
      'ok',
      names.length
        ? `Limited to ${names.join(', ')}.`
        : 'No longer limited: they see every group their role allows.',
    );
  });
  ui.post('/settings/members/:uid/role', async (req, reply) => {
    const uid = param(req, 'uid');
    if (!isUuid(uid)) return back(reply, 'err', 'Unknown person.');
    const pick = await pickRole(req, (req.body as Input).role);
    if ('err' in pick) return back(reply, 'err', pick.err);
    const role = pick.slug;
    if (!(await manageable(req, uid)))
      return back(
        reply,
        'err',
        'That person has more access than you, so you cannot change their role.',
      );
    if (
      role !== 'admin' &&
      !U(req).superadmin &&
      (await adminCount(U(req).orgId)) <= 1 &&
      (
        await db.query(
          `SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 AND role = 'admin'`,
          [U(req).orgId, uid],
        )
      ).rowCount
    )
      return back(reply, 'err', 'A team needs at least one admin.');
    await db.query('UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [
      U(req).orgId,
      uid,
      role,
    ]);
    return back(reply, 'ok', 'Role updated.');
  });

  ui.post('/settings/members/:uid/remove', async (req, reply) => {
    const uid = param(req, 'uid');
    if (!isUuid(uid)) return back(reply, 'err', 'Unknown person.');
    if (!(await manageable(req, uid)))
      return back(reply, 'err', 'That person has more access than you, so you cannot remove them.');
    if (
      !U(req).superadmin &&
      (await adminCount(U(req).orgId)) <= 1 &&
      (
        await db.query(
          `SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 AND role = 'admin'`,
          [U(req).orgId, uid],
        )
      ).rowCount
    )
      return back(reply, 'err', 'A team needs at least one admin.');
    await db.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [
      U(req).orgId,
      uid,
    ]);
    return back(reply, 'ok', 'Removed from this team.');
  });

  // Team admins may reset passwords of people who belong to no other team; superadmins may reset
  // anyone's.
  ui.post('/settings/users/:uid/password', async (req, reply) => {
    const uid = param(req, 'uid');
    const pw = String((req.body as Input).password ?? '');
    if (!isUuid(uid)) return back(reply, 'err', 'Unknown person.');
    const weak = checkPasswordStrength(pw);
    if (weak) return back(reply, 'err', weak);
    if (!(await canManage(U(req), uid)))
      return back(
        reply,
        'err',
        'You can only reset passwords for people who belong to this team alone.',
      );
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      uid,
      await hashPassword(pw),
    ]);
    await passwordChanged(db, uid);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [uid]);
    return back(reply, 'ok', 'Password changed. They have been signed out.');
  });

  ui.post('/settings/password', async (req, reply) => {
    const u = U(req);
    const b = req.body as Input;
    if (!u.userId)
      return back(
        reply,
        'err',
        'This sign-in is managed outside the app, so the password cannot be changed here.',
      );
    const row = (await db.query('SELECT password_hash FROM users WHERE id = $1', [u.userId]))
      .rows[0];
    if (!row || !(await verifyPassword(String(b.current ?? ''), row.password_hash)))
      return back(reply, 'err', 'Current password is wrong.');
    const weak = checkPasswordStrength(String(b.next ?? ''));
    if (weak) return back(reply, 'err', weak);
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      u.userId,
      await hashPassword(String(b.next)),
    ]);
    await passwordChanged(db, u.userId);
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [
      u.userId,
      sha256(readCookie(req, COOKIE_SESSION)),
    ]);
    return back(reply, 'ok', 'Password changed. Other sessions were signed out.');
  });
}
