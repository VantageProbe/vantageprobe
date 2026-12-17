import { passwordChanged } from './firstrun';
import { sha256, sameOrigin } from './auth';
import { html, APP_NAME, type Input } from './views';
import { checkPasswordStrength, hashPassword } from './users';
import { auditWrite } from './audit';
import { linkPage } from './accountpages';

import type { AccountKit } from './accountkit';
import { throttled, noteFail } from './accountkit';
import { param } from './input';

export function registerPasswordReset(kit: AccountKit): void {
  const { ui, db, cfg, page, mail, canEmail, issueLink } = kit;
  // ---------- forgot / set password by link (no sign-in needed) ----------
  ui.get('/forgot', async (_req, reply) => {
    if (!canEmail) return reply.redirect('/login');
    return page(
      reply,
      linkPage(
        'Reset your password',
        html`<p class="mut" style="margin:0 0 6px">Enter your username or email. If it matches an account with an email address, we send a link.</p>
      <form method="post" action="/forgot"><label for="q">Username or email</label><input id="q" name="q" type="text" autofocus required><button class="pri" type="submit">Send link</button></form>`,
      ),
    );
  });
  ui.post('/forgot', async (req, reply) => {
    if (!canEmail) return reply.redirect('/login');
    if (!sameOrigin(req)) return reply.code(403).send('Cross-site request blocked.');
    const key = `forgot|${req.ip}`;
    const generic = () =>
      page(
        reply,
        linkPage(
          'Check your email',
          html`<p>If that matches an account with an email address, a link to set a new password is on its way. It works once and expires in one hour.</p><p><a href="/login">Back to sign in</a></p>`,
        ),
      );
    if (await throttled(key)) return generic();
    await noteFail(key);
    const q = String((req.body as Input).q ?? '')
      .trim()
      .slice(0, 200);
    const who = (
      await db.query(
        'SELECT id, username, email FROM users WHERE NOT disabled AND email IS NOT NULL AND (lower(username) = lower($1) OR lower(email) = lower($1)) LIMIT 1',
        [q],
      )
    ).rows[0];
    if (who) {
      const { url } = await issueLink(who.id, 'reset', cfg.publicUrl);
      await mail!({
        to: who.email,
        subject: `Reset your ${APP_NAME} password`,
        text: `Someone (hopefully you) asked to reset the password for ${who.username} on ${APP_NAME}.\n\nChoose a new password here (works once, expires in 1 hour):\n${url}\n\nIf this was not you, ignore this email: nothing changes.`,
      }).catch((e) => console.error('mail:', (e as Error).message));
      await auditWrite(db, { actor: who.username, action: 'password.reset_requested', req });
    }
    return generic();
  });

  const tokenRow = async (token: string) =>
    (
      await db.query(
        `SELECT t.user_id, t.purpose, u.username FROM password_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.expires_at > now() AND NOT u.disabled`,
        [sha256(token)],
      )
    ).rows[0];
  const resetForm = (token: string, who: string, err = '') =>
    linkPage(
      'Choose a password',
      html`${err ? html`<div class="err" role="alert">${err}</div>` : ''}<p class="mut" style="margin:0 0 6px">For ${who}. At least 10 characters with letters and a digit.</p>
    <form method="post" action="/reset/${token}"><label for="a">New password</label><input id="a" name="password" type="password" autocomplete="new-password" required autofocus>
    <label for="b">Repeat it</label><input id="b" name="again" type="password" autocomplete="new-password" required><button class="pri" type="submit">Save password</button></form>`,
    );
  ui.get('/reset/:token', async (req, reply) => {
    const token = param(req, 'token');
    const row = await tokenRow(token);
    if (!row)
      return page(
        reply.code(410),
        linkPage(
          'Link expired',
          html`<p>This link was already used or has expired. Ask an admin for a new one${canEmail ? html` or <a href="/forgot">request a reset email</a>` : ''}.</p>`,
        ),
      );
    return page(reply, resetForm(token, row.username));
  });
  ui.post('/reset/:token', async (req, reply) => {
    if (!sameOrigin(req)) return reply.code(403).send('Cross-site request blocked.');
    const token = param(req, 'token');
    const row = await tokenRow(token);
    const b = req.body as Input;
    if (!row)
      return page(
        reply.code(410),
        linkPage(
          'Link expired',
          html`<p>This link was already used or has expired. Ask an admin for a new one.</p>`,
        ),
      );
    const pw = String(b.password ?? '');
    const bad =
      pw !== String(b.again ?? '') ? 'The two passwords differ.' : checkPasswordStrength(pw);
    if (bad) return page(reply.code(400), resetForm(token, row.username, bad));
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      row.user_id,
      await hashPassword(pw),
    ]);
    await passwordChanged(db, row.user_id);
    await db.query('DELETE FROM password_tokens WHERE user_id = $1', [row.user_id]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id]);
    await auditWrite(db, {
      actor: row.username,
      action: row.purpose === 'invite' ? 'password.set_from_invite' : 'password.reset_by_link',
      req,
    });
    return reply.redirect('/login?msg=password-set');
  });
}
