import { createHash, randomBytes } from 'node:crypto';
import { baseUrlFor } from './config';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  sha256,
  teamRolesFromGroups,
  cookieHeader,
  readCookie,
  COOKIE_SESSION,
  type Role,
} from './auth';

/** Ties a sign-in to the browser that started it, so a link an attacker started cannot finish in someone else's browser. */
const COOKIE_OIDC_STATE = 'cs_oidc_state';
import { auditWrite } from './audit';
import type { Config } from './config';
import type { Db } from './db';
import { asSystem } from './db';
import { verifyJwt, type Jwks } from './jwt';
import { createSession } from './users';
import { loginPage } from './account';

/**
 * OpenID Connect sign-in: authorization-code flow with PKCE, state and nonce; the ID token's
 * signature, issuer, audience,
 * expiry and nonce are all checked. The provider's groups claim becomes team roles. Nothing here
 * talks to a third-party
 * service except the identity provider you point it at.
 */
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}
type Json = Record<string, unknown>;
export type OidcFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class OidcError extends Error {}

export class OidcClient {
  private disc: { at: number; d: Discovery } | null = null;
  private keys: { at: number; k: Jwks } | null = null;
  constructor(
    readonly cfg: Config,
    private readonly fetcher: OidcFetch = fetch as unknown as OidcFetch,
  ) {}

  private async getJson(url: string, init?: Parameters<OidcFetch>[1]): Promise<Json> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await this.fetcher(url, { ...init, signal: ctl.signal });
      if (!res.ok) throw new OidcError(`${new URL(url).pathname} answered HTTP ${res.status}`);
      return (await res.json()) as Json;
    } catch (e) {
      throw e instanceof OidcError
        ? e
        : new OidcError(`could not reach the identity provider (${(e as Error).message})`);
    } finally {
      clearTimeout(timer);
    }
  }

  async discovery(): Promise<Discovery> {
    if (this.disc && Date.now() - this.disc.at < 3600_000) return this.disc.d;
    const d = (await this.getJson(
      `${this.cfg.oidcIssuer}/.well-known/openid-configuration`,
    )) as unknown as Discovery;
    if (d.issuer !== this.cfg.oidcIssuer)
      throw new OidcError('the provider reports a different issuer than OIDC_ISSUER');
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const)
      if (!d[k]) throw new OidcError(`discovery document has no ${k}`);
    this.disc = { at: Date.now(), d };
    return d;
  }

  private async jwks(force: boolean): Promise<Jwks> {
    if (!force && this.keys && Date.now() - this.keys.at < 600_000) return this.keys.k;
    const k = (await this.getJson((await this.discovery()).jwks_uri)) as unknown as Jwks;
    this.keys = { at: Date.now(), k };
    return k;
  }

  async authorizeUrl(
    redirect: string,
    state: string,
    nonce: string,
    challenge: string,
  ): Promise<string> {
    const u = new URL((await this.discovery()).authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: 'code',
      client_id: this.cfg.oidcClientId,
      redirect_uri: redirect,
      scope: this.cfg.oidcScopes,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }))
      u.searchParams.set(k, v);
    return u.toString();
  }

  /** Trades the code for tokens and returns the verified identity. */
  async complete(
    code: string,
    redirect: string,
    verifier: string,
    nonce: string,
  ): Promise<{ claims: Json; groups: string[] }> {
    const d = await this.discovery();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      client_id: this.cfg.oidcClientId,
      code_verifier: verifier,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (this.cfg.oidcClientSecret)
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.cfg.oidcClientId)}:${encodeURIComponent(this.cfg.oidcClientSecret)}`).toString('base64')}`;
    const tok = await this.getJson(d.token_endpoint, {
      method: 'POST',
      headers,
      body: body.toString(),
    });
    const idToken = String(tok.id_token ?? '');
    if (!idToken) throw new OidcError('the provider returned no ID token');
    let verified: { payload: Json };
    try {
      verified = verifyJwt(idToken, await this.jwks(false));
    } catch (e) {
      if ((e as Error).message.includes('no matching') || (e as Error).message === 'bad signature')
        verified = verifyJwt(idToken, await this.jwks(true));
      else throw e;
    } // keys rotate: look again once
    const c = verified.payload;
    if (c.iss !== this.cfg.oidcIssuer)
      throw new OidcError('the ID token was issued by someone else');
    const aud = Array.isArray(c.aud) ? c.aud.map(String) : [String(c.aud)];
    if (!aud.includes(this.cfg.oidcClientId))
      throw new OidcError('the ID token is for a different application');
    if (aud.length > 1 && c.azp !== this.cfg.oidcClientId)
      throw new OidcError('the ID token was authorized for a different party');
    const now = Date.now() / 1000;
    if (typeof c.exp !== 'number' || c.exp + 60 < now)
      throw new OidcError('the ID token has expired');
    if (typeof c.nbf === 'number' && c.nbf - 60 > now)
      throw new OidcError('the ID token is not valid yet');
    if (c.nonce !== nonce) throw new OidcError('the ID token does not match this sign-in attempt');
    if (!c.sub) throw new OidcError('the ID token has no subject');
    let claims: Json = c,
      groups = toList(c[this.cfg.oidcGroupsClaim]);
    // Some providers keep profile data and groups at the userinfo endpoint instead of in the token.
    if (
      (!groups.length || (!c.email && !c.preferred_username)) &&
      d.userinfo_endpoint &&
      typeof tok.access_token === 'string'
    ) {
      try {
        const ui = await this.getJson(d.userinfo_endpoint, {
          headers: { authorization: `Bearer ${tok.access_token}`, accept: 'application/json' },
        });
        if (ui.sub === c.sub) {
          claims = { ...ui, ...c };
          if (!groups.length) groups = toList(ui[this.cfg.oidcGroupsClaim]);
        }
      } catch (e) {
        console.warn(
          `oidc: userinfo request failed (${(e as Error).message}); using the ID token alone`,
        );
      }
    }
    return { claims, groups };
  }
}

const toList = (v: unknown): string[] =>
  (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(/[,\s]+/) : []).filter(
    Boolean,
  );
const b64u = (b: Buffer) => b.toString('base64url');

export interface Access {
  superadmin: boolean;
  teams: Map<string, Role>;
}
/** What the provider's groups (and the default-team setting) allow. */
export function accessFor(cfg: Config, groups: string[]): Access {
  const teams = cfg.oidcTeamGroupPrefix
    ? teamRolesFromGroups(groups, cfg.oidcTeamGroupPrefix)
    : new Map<string, Role>();
  if (cfg.oidcDefaultTeam && !teams.has(cfg.oidcDefaultTeam))
    teams.set(cfg.oidcDefaultTeam, cfg.oidcDefaultRole);
  return { superadmin: !!cfg.oidcAdminGroup && groups.includes(cfg.oidcAdminGroup), teams };
}

const usernameFor = (claims: Json): string => {
  const raw = String(claims.preferred_username || claims.email || claims.sub).trim();
  const clean = raw
    .replace(/[^A-Za-z0-9._@-]/g, '_')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 60);
  return clean.length >= 2
    ? clean
    : `sso_${String(claims.sub)
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 20)}`;
};

/** Finds or creates the local account for a verified identity and brings its team roles in line with the groups. */
export async function provision(
  db: Db,
  cfg: Config,
  claims: Json,
  groups: string[],
): Promise<{ userId: string; username: string } | { denied: string }> {
  const access = accessFor(cfg, groups);
  if (!access.superadmin && !access.teams.size) {
    // Microsoft Entra ID leaves the groups out of the token when a person is in too many of them,
    // and points at Graph instead.
    const overage =
      !groups.length && typeof (claims._claim_names as Json | undefined)?.groups === 'string';
    return {
      denied: overage
        ? 'The identity provider sent too many groups to fit in the sign-in token (group overage). Limit the groups sent to this application (Entra: "Groups assigned to the application"), or use group names that are assigned to it.'
        : 'Your account is not in a group that may use this application.',
    };
  }
  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
  if (
    cfg.oidcAllowedDomains.length &&
    !(email && cfg.oidcAllowedDomains.includes(email.split('@')[1] ?? ''))
  )
    return { denied: 'Your email domain is not allowed to sign in here.' };
  const iss = cfg.oidcIssuer,
    sub = String(claims.sub);
  return asSystem(async () => {
    let u = (
      await db.query(
        'SELECT id, username, disabled FROM users WHERE oidc_issuer = $1 AND oidc_sub = $2',
        [iss, sub],
      )
    ).rows[0];
    if (!u && email && claims.email_verified === true) {
      // An existing account (made by an admin or by SCIM) is linked by verified email, never taken
      // over by an unverified claim.
      u = (
        await db.query(
          `SELECT id, username, disabled FROM users WHERE oidc_sub IS NULL AND lower(email) = $1 ORDER BY created_at LIMIT 1`,
          [email],
        )
      ).rows[0];
      if (u)
        await db.query('UPDATE users SET oidc_issuer = $2, oidc_sub = $3 WHERE id = $1', [
          u.id,
          iss,
          sub,
        ]);
    }
    const emailFree =
      !!email &&
      !(
        await db.query('SELECT 1 FROM users WHERE lower(email) = $1 AND id IS DISTINCT FROM $2', [
          email,
          u?.id ?? null,
        ])
      ).rowCount;
    if (!u) {
      if (!cfg.oidcAutoCreate)
        return { denied: 'No account exists for you yet. Ask an administrator to add you.' };
      let name = usernameFor(claims);
      if (
        (await db.query('SELECT 1 FROM users WHERE lower(username) = lower($1)', [name])).rowCount
      )
        name = `${name.slice(0, 50)}_${randomBytes(3).toString('hex')}`;
      u = (
        await db.query(
          `INSERT INTO users (username, password_hash, email, oidc_issuer, oidc_sub) VALUES ($1,'oidc$-$-',$2,$3,$4) RETURNING id, username, disabled`,
          [name, emailFree ? email : null, iss, sub],
        )
      ).rows[0];
    }
    if (u.disabled) return { denied: 'This account is disabled.' };
    await db.query(
      'UPDATE users SET superadmin = $2, last_login = now(), email = COALESCE(email, $3) WHERE id = $1',
      [u.id, access.superadmin, emailFree ? email : null],
    );
    // Sync only what the provider granted: roles an admin set by hand (source local) are left
    // alone.
    const slugs = [...access.teams.keys()];
    // A group that names a role the team does not have grants nothing (never a guess at a lower or
    // higher one).
    const orgs = (
      await db.query(
        'SELECT o.id, o.slug, r.slug AS role FROM orgs o JOIN roles r ON r.org_id = o.id WHERE o.slug = ANY($1)',
        [slugs],
      )
    ).rows.filter((o) => access.teams.get(o.slug) === o.role);
    await db.query(
      `DELETE FROM org_members WHERE user_id = $1 AND source = 'oidc' AND org_id <> ALL($2::uuid[])`,
      [u.id, orgs.map((o) => o.id)],
    );
    for (const o of orgs)
      await db.query(
        `INSERT INTO org_members (org_id, user_id, role, source) VALUES ($1,$2,$3,'oidc') ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role WHERE org_members.source = 'oidc'`,
        [o.id, u.id, access.teams.get(o.slug)],
      );
    return { userId: u.id as string, username: u.username as string };
  });
}

export function registerOidc(app: FastifyInstance, db: Db, cfg: Config, fetcher?: OidcFetch): void {
  if (!cfg.oidcIssuer) return;
  if (!cfg.oidcClientId) throw new Error('OIDC_CLIENT_ID is required when OIDC_ISSUER is set');
  const client = new OidcClient(cfg, fetcher);
  const redirectOf = (req: FastifyRequest) => `${baseUrlFor(cfg, req)}/login/oidc/callback`;
  const fail = (reply: FastifyReply, code: number, msg: string) =>
    reply
      .code(code)
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(loginPage(msg, '', '', false, cfg.oidcButton));

  app.get('/login/oidc', async (req, reply) => {
    const state = b64u(randomBytes(24)),
      nonce = b64u(randomBytes(24)),
      verifier = b64u(randomBytes(48));
    const next = String((req.query as Json).next ?? '');
    await db.query(`DELETE FROM oidc_logins WHERE expires_at < now()`);
    await db.query(
      `INSERT INTO oidc_logins (state_hash, verifier, nonce, next, expires_at) VALUES ($1,$2,$3,$4, now() + interval '10 minutes')`,
      [sha256(state), verifier, nonce, /^\/(?!\/)/.test(next) ? next : null],
    );
    reply.header(
      'set-cookie',
      cookieHeader(cfg, COOKIE_OIDC_STATE, state, 600, req.protocol === 'https'),
    );
    try {
      return reply.redirect(
        await client.authorizeUrl(
          redirectOf(req),
          state,
          nonce,
          b64u(createHash('sha256').update(verifier).digest()),
        ),
      );
    } catch (e) {
      return fail(reply, 502, `Single sign-on is unavailable: ${(e as Error).message}`);
    }
  });

  app.get('/login/oidc/callback', async (req, reply) => {
    const q = req.query as Record<string, string>;
    if (q.error)
      return fail(
        reply,
        401,
        `The identity provider refused the sign-in: ${String(q.error_description || q.error).slice(0, 200)}`,
      );
    const bound = q.state && readCookie(req, COOKIE_OIDC_STATE) === String(q.state);
    const row = bound
      ? (
          await db.query(
            'DELETE FROM oidc_logins WHERE state_hash = $1 AND expires_at > now() RETURNING verifier, nonce, next',
            [sha256(String(q.state))],
          )
        ).rows[0]
      : null; // single use
    if (!row || !q.code)
      return fail(reply, 400, 'That sign-in expired or was not started here. Try again.');
    reply.header(
      'set-cookie',
      cookieHeader(cfg, COOKIE_OIDC_STATE, '', 0, req.protocol === 'https'),
    );
    let result: Awaited<ReturnType<typeof provision>>;
    try {
      const { claims, groups } = await client.complete(
        String(q.code),
        redirectOf(req),
        row.verifier,
        row.nonce,
      );
      result = await provision(db, cfg, claims, groups);
    } catch (e) {
      await auditWrite(db, {
        actor: 'sso',
        actorType: 'sso',
        action: 'login.sso_failed',
        req,
        detail: (e as Error).message,
      });
      return fail(
        reply,
        401,
        e instanceof OidcError
          ? `Sign-in failed: ${e.message}.`
          : `Sign-in failed: ${(e as Error).message}`,
      );
    }
    if ('denied' in result) {
      await auditWrite(db, {
        actor: 'sso',
        actorType: 'sso',
        action: 'login.sso_denied',
        req,
        detail: result.denied,
      });
      return fail(reply, 403, result.denied);
    }
    await auditWrite(db, { actor: result.username, action: 'login', req, detail: 'via oidc' });
    reply.header(
      'set-cookie',
      cookieHeader(
        cfg,
        COOKIE_SESSION,
        await createSession(db, result.userId),
        7 * 86400,
        req.protocol === 'https',
      ),
    );
    return reply.redirect(row.next ?? '/');
  });
}
