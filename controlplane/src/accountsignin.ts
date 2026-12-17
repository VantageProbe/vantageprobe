import type { FastifyReply, FastifyRequest } from 'fastify';
import { sha256, cookieHeader, COOKIE_ORG, COOKIE_SESSION, readCookie, sameOrigin } from './auth';
import type { Input } from './views';
import { createSession, endSession, loginWithPassword } from './users';
import { auditWrite } from './audit';
import { loginPage, totpPage } from './accountpages';

import { randomBytes } from 'node:crypto';
import { matchStep, normaliseRecovery } from './totp';
import type { AccountKit } from './accountkit';
import { throttled, noteFail, clearFails, envLogin } from './accountkit';

export function registerSignIn(kit: AccountKit): void {
  const { ui, db, cfg, page, canEmail, U, totpSecretOf } = kit;
  ui.get('/login', async (req, reply) => {
    if (cfg.authMode === 'header') return reply.redirect('/');
    const msg = String((req.query as Input).msg ?? '');
    return page(
      reply,
      loginPage(
        '',
        String((req.query as Input).next ?? ''),
        msg === 'password-set' ? 'Your password is set. Sign in with it.' : '',
        canEmail,
      ),
    );
  });

  ui.post('/login', async (req, reply) => {
    if (cfg.authMode === 'header') return reply.redirect('/');
    if (!sameOrigin(req)) return reply.code(403).send('Cross-site request blocked.');
    const b = req.body as Input;
    const username = String(b.username ?? '')
        .trim()
        .slice(0, 100),
      password = String(b.password ?? '').slice(0, 200);
    const key = `${req.ip}|${username.toLowerCase()}`;
    if (await throttled(key))
      return page(
        reply.code(429),
        loginPage('Too many failed attempts. Wait a few minutes and try again.', '', '', canEmail),
      );
    let userId = await envLogin(db, cfg, username, password);
    if (!userId) {
      const who = await loginWithPassword(db, username, password);
      userId = who?.userId ?? null;
    }
    if (!userId) {
      await noteFail(key);
      await auditWrite(db, {
        actor: username || 'unknown',
        action: 'login.failed',
        outcome: 'failed',
        req,
      });
      return page(reply.code(401), loginPage('Wrong username or password.', '', '', canEmail));
    }
    await clearFails(key);
    const next = String(b.next ?? '');
    if (
      (await db.query('SELECT totp_enabled FROM users WHERE id = $1', [userId])).rows[0]
        ?.totp_enabled
    ) {
      const ch = randomBytes(32).toString('base64url');
      await db.query(
        `INSERT INTO login_challenges (token_hash, user_id, next, expires_at) VALUES ($1,$2,$3, now() + interval '5 minutes')`,
        [sha256(ch), userId, next],
      );
      return page(reply, totpPage(ch));
    }
    return finishLogin(req, reply, userId, username, next);
  });
  async function finishLogin(
    req: FastifyRequest,
    reply: FastifyReply,
    userId: string,
    username: string,
    next: string,
  ) {
    await auditWrite(db, { actor: username, action: 'login', req });
    const token = await createSession(db, userId);
    reply.header(
      'set-cookie',
      cookieHeader(cfg, COOKIE_SESSION, token, 7 * 86400, req.protocol === 'https'),
    );
    return reply.redirect(/^\/(?!\/)/.test(next) && !next.startsWith('/login') ? next : '/');
  }

  ui.post('/login/2fa', async (req, reply) => {
    if (!sameOrigin(req)) return reply.code(403).send('Cross-site request blocked.');
    const b = req.body as Input;
    const ch = String(b.challenge ?? ''),
      code = String(b.code ?? '');
    const row = (
      await db.query(
        `SELECT c.user_id, c.next, c.tries, u.username, u.totp_secret, u.totp_recovery, u.totp_last_step FROM login_challenges c JOIN users u ON u.id = c.user_id WHERE c.token_hash = $1 AND c.expires_at > now()`,
        [sha256(ch)],
      )
    ).rows[0];
    if (!row)
      return page(
        reply.code(401),
        loginPage('That sign-in expired. Start again.', '', '', canEmail),
      );
    const bad = async (msg: string) => {
      const tries = (
        await db.query(
          'UPDATE login_challenges SET tries = tries + 1 WHERE token_hash = $1 RETURNING tries',
          [sha256(ch)],
        )
      ).rows[0].tries;
      await auditWrite(db, {
        actor: row.username,
        action: 'login.2fa_failed',
        outcome: 'failed',
        req,
      });
      if (tries >= 5) {
        await db.query('DELETE FROM login_challenges WHERE token_hash = $1', [sha256(ch)]);
        return page(
          reply.code(429),
          loginPage('Too many wrong codes. Sign in again.', '', '', canEmail),
        );
      }
      return page(reply.code(401), totpPage(ch, msg));
    };
    const secret = totpSecretOf(row.user_id, row.totp_secret ?? '');
    if (!secret)
      return bad(
        'Two-factor sign-in cannot be checked on this server (is SECRETS_KEY set?). Ask an administrator to reset it.',
      );
    const step = matchStep(secret, code);
    if (step !== null) {
      if (row.totp_last_step !== null && step <= Number(row.totp_last_step))
        return bad('That code was already used. Wait for the next one.');
      await db.query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [row.user_id, step]);
    } else {
      const h = sha256(normaliseRecovery(code));
      const used =
        (row.totp_recovery as string[]).includes(h) &&
        (
          await db.query(
            'UPDATE users SET totp_recovery = array_remove(totp_recovery, $2) WHERE id = $1 AND $2 = ANY(totp_recovery)',
            [row.user_id, h],
          )
        ).rowCount;
      if (!used) return bad('That code is not right.');
      await auditWrite(db, { actor: row.username, action: 'login.recovery_code_used', req });
    }
    await db.query('DELETE FROM login_challenges WHERE token_hash = $1', [sha256(ch)]);
    return finishLogin(req, reply, row.user_id, row.username, row.next ?? '');
  });

  ui.post('/logout', async (req, reply) => {
    if (!sameOrigin(req)) return reply.code(403).send('Cross-site request blocked.');
    const sid = readCookie(req, COOKIE_SESSION);
    if (sid) await endSession(db, sid);
    reply.header('set-cookie', [
      cookieHeader(cfg, COOKIE_SESSION, '', 0, req.protocol === 'https'),
      cookieHeader(cfg, COOKIE_ORG, '', 0, req.protocol === 'https'),
    ]);
    return reply.redirect('/login');
  });

  ui.post('/org/switch', async (req, reply) => {
    const slug = String((req.body as Input).org ?? '');
    if (U(req).orgs.some((o) => o.slug === slug))
      reply.header(
        'set-cookie',
        cookieHeader(cfg, COOKIE_ORG, slug, 365 * 86400, req.protocol === 'https'),
      );
    return reply.redirect('/');
  });
}
