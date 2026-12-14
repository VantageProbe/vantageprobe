import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Config } from './config';
import { asSystem, type Db } from './db';

/**
 * The key that encrypts team secrets and two-factor seeds. SECRETS_KEY in the environment wins. When it is not set, a key made on the first start is kept in the
 * data folder (a different place from the database, so a database backup alone cannot open what it holds) and used from then on.
 *
 * What this never does: make a new key for a database that already holds encrypted data. That data would become unreadable without a word, so it says so
 * instead and leaves the features that need a key switched off until the real key is put back.
 */
export type KeySource = 'env' | 'file' | 'generated' | 'missing-data' | 'none';

export const keyFilePath = (dir = process.env.DATA_DIR ?? '/data') => path.join(dir, 'secrets.key');
const HEX64 = /^[0-9a-fA-F]{64}$/;

async function holdsEncryptedData(db: Db): Promise<boolean> {
  const r = await asSystem(() =>
    db.query(
      `SELECT EXISTS (SELECT 1 FROM secrets) OR EXISTS (SELECT 1 FROM users WHERE totp_enabled) AS held`,
    ),
  );
  return r.rows[0]?.held === true;
}

export async function ensureSecretsKey(
  db: Db,
  cfg: Config,
  dir?: string,
): Promise<{ source: KeySource; message: string }> {
  if (cfg.secretsKey) return { source: 'env', message: '' };
  const file = keyFilePath(dir);
  const read = () => {
    try {
      const k = fs.readFileSync(file, 'utf8').trim();
      return HEX64.test(k) ? k : null;
    } catch {
      return null;
    }
  };
  let k = read();
  if (k) {
    cfg.secretsKey = k;
    return {
      source: 'file',
      message: `team secrets and two-factor sign-in use the key in ${file}`,
    };
  }
  if (fs.existsSync(file))
    return {
      source: 'none',
      message: `${file} exists but does not hold a 64-character hex key, so team secrets and two-factor sign-in are off until it is fixed or SECRETS_KEY is set`,
    };
  if (await holdsEncryptedData(db))
    return {
      source: 'missing-data',
      message:
        'this database holds team secrets or two-factor sign-ins, but SECRETS_KEY is not set and there is no key file. A new key would make them unreadable, so none was made: set SECRETS_KEY to the key they were saved with (or put the old key file back)',
    };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    fs.chmodSync(file, 0o600);
  } catch (e) {
    // another replica sharing the folder may have written it a moment ago
    k = read();
    if (k) {
      cfg.secretsKey = k;
      return {
        source: 'file',
        message: `team secrets and two-factor sign-in use the key in ${file}`,
      };
    }
    return {
      source: 'none',
      message: `team secrets and two-factor sign-in are off: no SECRETS_KEY is set and a key could not be saved in ${path.dirname(file)} (${(e as Error).message})`,
    };
  }
  cfg.secretsKey = read() ?? '';
  return {
    source: 'generated',
    message: `no SECRETS_KEY was set, so a key was made and saved in ${file}. Back that file up with your database: without it the secrets stored here cannot be read. With more than one control plane, set the same SECRETS_KEY on all of them`,
  };
}

const TOKEN = /^syn_[0-9a-f]{48}$/;

/**
 * The token of the agent that runs beside the control plane. BOOTSTRAP_AGENT_TOKEN wins. Otherwise, when BOOTSTRAP_AGENT_TOKEN_FILE names a file (the compose
 * file shares a private volume with the agent), the token is read from it, or made and saved there the first time. The agent reads the same file.
 */
export function ensureBootstrapToken(cfg: Config): {
  source: 'env' | 'file' | 'generated' | 'none';
  message: string;
} {
  if (cfg.bootstrapAgentToken) return { source: 'env', message: '' };
  const file = cfg.bootstrapTokenFile;
  if (!file) return { source: 'none', message: '' };
  const read = () => {
    try {
      const t = fs.readFileSync(file, 'utf8').trim();
      return TOKEN.test(t) ? t : null;
    } catch {
      return null;
    }
  };
  let t = read();
  if (t) {
    cfg.bootstrapAgentToken = t;
    return { source: 'file', message: '' };
  }
  if (fs.existsSync(file))
    return {
      source: 'none',
      message: `${file} does not hold a token made here (syn_ and 48 hex characters), so the agent beside the control plane is not set up. Delete the file to have a new one made, or set BOOTSTRAP_AGENT_TOKEN`,
    };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The agent is another container reading a volume only the two of them share, so the file is readable by others; the token reaches nothing but this agent.
    fs.writeFileSync(file, `syn_${randomBytes(24).toString('hex')}\n`, { mode: 0o644, flag: 'wx' });
  } catch (e) {
    t = read();
    if (t) {
      cfg.bootstrapAgentToken = t;
      return { source: 'file', message: '' };
    }
    return {
      source: 'none',
      message: `no BOOTSTRAP_AGENT_TOKEN is set and one could not be saved in ${file} (${(e as Error).message})`,
    };
  }
  cfg.bootstrapAgentToken = read() ?? '';
  return {
    source: 'generated',
    message: `no BOOTSTRAP_AGENT_TOKEN was set, so a token for the agent beside this server was made and saved in ${file}`,
  };
}
