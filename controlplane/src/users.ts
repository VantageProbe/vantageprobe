import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Db } from './db';
import { sha256 } from './auth';

export const SESSION_DAYS = 7;

/** scrypt on the thread pool: a sign-in must not hold up every other request while it computes. */
function derive(pw: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pw, salt, 32, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${(await derive(pw, salt)).toString('hex')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const a = await derive(pw, Buffer.from(salt, 'hex')),
    b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function checkPasswordStrength(pw: string): string | null {
  if (pw.length < 10) return 'Use at least 10 characters.';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'Use letters and at least one digit.';
  return null;
}

export interface OrgRef {
  id: string;
  slug: string;
  name: string;
  role: string;
}

/** A signed-in person and everything they may reach. */
export interface Principal {
  name: string;
  userId: string | null; // null for the built-in admin/viewer and for header (single sign-on) users
  superadmin: boolean;
  orgs: OrgRef[];
}

export async function allOrgs(db: Db, role: string): Promise<OrgRef[]> {
  return (await db.query('SELECT id, slug, name FROM orgs ORDER BY name')).rows.map((o) => ({
    ...o,
    role,
  }));
}

export async function principalForUser(
  db: Db,
  u: { id: string; username: string; superadmin: boolean },
): Promise<Principal> {
  if (u.superadmin)
    return { name: u.username, userId: u.id, superadmin: true, orgs: await allOrgs(db, 'admin') };
  const { rows } = await db.query(
    `SELECT o.id, o.slug, o.name, m.role FROM org_members m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY o.name`,
    [u.id],
  );
  return { name: u.username, userId: u.id, superadmin: false, orgs: rows };
}

/** Username + password for the local accounts (also accepted over HTTP Basic for scripts). */
export async function loginWithPassword(
  db: Db,
  username: string,
  password: string,
): Promise<Principal | null> {
  const { rows } = await db.query(
    'SELECT id, username, password_hash, superadmin, disabled FROM users WHERE lower(username) = lower($1)',
    [username],
  );
  const u = rows[0];
  // Verify against something even when the user is unknown so timing does not reveal which names
  // exist.
  const ok = await verifyPassword(password, u?.password_hash ?? 'scrypt$00$00');
  if (!u || !ok || u.disabled) return null;
  await db.query('UPDATE users SET last_login = now() WHERE id = $1', [u.id]);
  return principalForUser(db, u);
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + make_interval(days => $3))`,
    [sha256(token), userId, SESSION_DAYS],
  );
  return token;
}

export async function principalForSession(db: Db, token: string): Promise<Principal | null> {
  const { rows } = await db.query(
    `SELECT u.id, u.username, u.superadmin FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled`,
    [sha256(token)],
  );
  return rows[0] ? principalForUser(db, rows[0]) : null;
}

export async function endSession(db: Db, token: string): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export const slugifyOrg = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
