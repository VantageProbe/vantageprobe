import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';
import type { Config } from './config';
import type { Db } from './db';
import { hashPassword } from './users';

/**
 * A first start with nothing configured. When no ADMIN_PASSWORD is set and nobody has an account yet, the administrator is created with a password
 * made here: printed once in the log, kept in a file in the data folder until it is changed, and flagged so the interface asks for a new one. Anything
 * set in the environment wins, and an install that already has people in it is never touched.
 */

// no 0/O, 1/l/I: it is read off a screen and typed
const ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 24 characters in four groups, about 137 bits. */
export function generatePassword(): string {
  const g = () => Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return [g(), g(), g(), g()].join('-');
}

export const initialPasswordFile = (dir = process.env.DATA_DIR ?? '/data') =>
  path.join(dir, 'initial-admin-password');

function writeFile(file: string, text: string): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

export interface FirstRun {
  username: string;
  password: string;
  file: string | null;
}

/** Creates the generated administrator when it applies; null when it does not (or another replica got there first). */
export async function ensureInitialAdmin(
  db: Db,
  cfg: Config,
  dir?: string,
): Promise<FirstRun | null> {
  if (cfg.authMode !== 'basic' || cfg.adminPassword) return null;
  const password = generatePassword();
  const r = await db.query(
    `INSERT INTO users (username, password_hash, superadmin, initial_password)
     SELECT $1, $2, true, true WHERE NOT EXISTS (SELECT 1 FROM users)
     ON CONFLICT (username) DO NOTHING RETURNING id`,
    [cfg.adminUser, await hashPassword(password)],
  );
  if (!r.rowCount) return null;
  const file = initialPasswordFile(dir);
  const kept = writeFile(
    file,
    `VantageProbe first start\nusername: ${cfg.adminUser}\npassword: ${password}\n\nThis file is deleted when the password is changed (Settings, Password).\n`,
  );
  return { username: cfg.adminUser, password, file: kept ? file : null };
}

/** What to print: boxed so it is not missed among the start-up lines. */
export function firstRunNotice(f: FirstRun): string {
  const lines = [
    'VantageProbe first start: no ADMIN_PASSWORD was set, so an administrator was created.',
    '',
    `  Sign in as:  ${f.username}`,
    `  Password:    ${f.password}`,
    '',
    'This is shown once. ' +
      (f.file
        ? `It is also saved in ${f.file} until you change it.`
        : 'It could not be saved to a file: write it down now.'),
    'Change it under Settings, Password. To choose your own from the start, set ADMIN_PASSWORD.',
  ];
  const w = Math.max(...lines.map((l) => l.length));
  const bar = '='.repeat(w + 4);
  return [bar, ...lines.map((l) => `| ${l.padEnd(w)} |`), bar].join('\n');
}

// Whether a person still has the generated password. Asked on every page, so it is remembered for a few seconds.
const seen = new Map<string, { v: boolean; at: number }>();
const TTL_MS = 15_000;

export async function hasInitialPassword(
  db: Db,
  userId: string,
  now = Date.now(),
): Promise<boolean> {
  const c = seen.get(userId);
  if (c && now - c.at < TTL_MS) return c.v;
  const v = !!(await db.query('SELECT 1 FROM users WHERE id = $1 AND initial_password', [userId]))
    .rowCount;
  seen.set(userId, { v, at: now });
  return v;
}

/** Called wherever a password is set: the generated one is gone, and so is the file that held it. */
export async function passwordChanged(db: Db, userId: string, dir?: string): Promise<void> {
  await db.query('UPDATE users SET initial_password = false WHERE id = $1 AND initial_password', [
    userId,
  ]);
  seen.delete(userId);
  const left = await db.query('SELECT 1 FROM users WHERE initial_password LIMIT 1');
  if (!left.rowCount) {
    try {
      fs.rmSync(initialPasswordFile(dir), { force: true });
    } catch {
      /* nothing to remove, or not ours to remove */
    }
  }
}

export const forgetInitialCache = () => seen.clear();
