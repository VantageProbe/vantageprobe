import { sha256, COOKIE_SESSION, readCookie } from './auth';
import { html, layout, type Input } from './views';
import { verifyPassword } from './users';

import { encryptSecret, secretsKey } from './secrets';
import { matchStep, newSecret, normaliseRecovery, recoveryCodes } from './totp';
import type { AccountKit } from './accountkit';
import { isUuid } from './accountkit';
import { param } from './input';

export function registerTwoFactor(kit: AccountKit): void {
  const { ui, db, cfg, page, U, back, totpSecretOf, needSuper } = kit;
  // ---------- two-factor sign-in ----------
  ui.post('/settings/2fa/start', async (req, reply) => {
    const u = U(req);
    if (!u.userId) return back(reply, 'err', 'This sign-in is managed outside the app.');
    const k = secretsKey(cfg);
    if (!k)
      return back(
        reply,
        'err',
        'Two-factor sign-in stores its key encrypted: set SECRETS_KEY on the control plane and restart.',
      );
    if (
      (await db.query('SELECT totp_enabled FROM users WHERE id = $1', [u.userId])).rows[0]
        ?.totp_enabled
    )
      return back(reply, 'err', 'Two-factor sign-in is already on.');
    await db.query('UPDATE users SET totp_secret = $2 WHERE id = $1', [
      u.userId,
      encryptSecret(k, `totp:${u.userId}`, newSecret()),
    ]);
    return reply.redirect('/settings?tab=account&setup2fa=1');
  });
  ui.post('/settings/2fa/confirm', async (req, reply) => {
    const u = U(req);
    if (!u.userId) return reply.redirect('/settings');
    const row = (
      await db.query('SELECT totp_secret, totp_enabled FROM users WHERE id = $1', [u.userId])
    ).rows[0];
    const secret =
      row?.totp_secret && !row.totp_enabled ? totpSecretOf(u.userId, row.totp_secret) : null;
    if (!secret) return back(reply, 'err', 'Start the setup first.');
    const step = matchStep(secret, String((req.body as Input).code ?? ''));
    if (step === null)
      return reply.redirect(
        `/settings?setup2fa=1&err=${encodeURIComponent('That code is not right. Check the time on your phone and try again.')}`,
      );
    const codes = recoveryCodes();
    await db.query(
      'UPDATE users SET totp_enabled = true, totp_recovery = $2, totp_last_step = $3 WHERE id = $1',
      [u.userId, codes.map((c) => sha256(normaliseRecovery(c))), step],
    );
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [
      u.userId,
      sha256(readCookie(req, COOKIE_SESSION)),
    ]);
    return page(
      reply,
      layout(
        'Recovery codes',
        u,
        '/settings',
        html`<h1>Two-factor sign-in is on</h1><div class="card"><p>Save these recovery codes somewhere safe. Each works once if you lose your phone. They are shown only now.</p>
      <pre class="mono" data-copy="the recovery codes" style="font-size:16px;line-height:1.8;user-select:all">${codes.join('\n')}</pre><a class="btn pri" href="/settings">Done</a></div>`,
      ),
    );
  });
  ui.post('/settings/2fa/disable', async (req, reply) => {
    const u = U(req);
    const b = req.body as Input;
    if (!u.userId) return reply.redirect('/settings');
    const row = (
      await db.query(
        'SELECT password_hash, totp_secret, totp_enabled, totp_recovery FROM users WHERE id = $1',
        [u.userId],
      )
    ).rows[0];
    if (!row?.totp_enabled) return back(reply, 'err', 'Two-factor sign-in is not on.');
    if (!(await verifyPassword(String(b.password ?? ''), row.password_hash)))
      return back(reply, 'err', 'Password is wrong.');
    const secret = totpSecretOf(u.userId, row.totp_secret ?? '');
    const ok =
      (secret && matchStep(secret, String(b.code ?? '')) !== null) ||
      (row.totp_recovery as string[]).includes(sha256(normaliseRecovery(String(b.code ?? ''))));
    if (!ok) return back(reply, 'err', 'That code is not right.');
    await db.query(
      `UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_recovery = '{}', totp_last_step = NULL WHERE id = $1`,
      [u.userId],
    );
    return back(reply, 'ok', 'Two-factor sign-in is off.');
  });
  ui.post('/settings/users/:uid/reset-2fa', async (req, reply) => {
    if (!needSuper(req, reply)) return reply;
    const uid = param(req, 'uid');
    if (isUuid(uid)) {
      await db.query(
        `UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_recovery = '{}', totp_last_step = NULL WHERE id = $1`,
        [uid],
      );
      await db.query('DELETE FROM sessions WHERE user_id = $1', [uid]);
    }
    return back(reply, 'ok', 'Two-factor sign-in reset. They can set it up again.');
  });
}
