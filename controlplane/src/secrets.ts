import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Config } from './config';
import type { Db } from './db';
import { cleanReference, SecretReferenceError } from './externalsecrets';

/**
 * Team secrets. Values are encrypted with AES-256-GCM using SECRETS_KEY and never shown again after
 * saving.
 * A check uses one by writing {{secret.NAME}} in its target or config (HTTP headers, API steps,
 * ...); browser
 * checks can also list names in `secrets` and read them as process.env.VANTAGEPROBE_SECRET_<NAME>. The
 * control plane
 * substitutes the values into the job when an agent leases it, so agents never store them.
 */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const REF = /\{\{\s*secret\.([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}/g;
export const MAX_SECRET_BYTES = 8192;

export function secretsKey(cfg: Config): Buffer | null {
  return /^[0-9a-fA-F]{64}$/.test(cfg.secretsKey) ? Buffer.from(cfg.secretsKey, 'hex') : null;
}
/** Old keys (SECRETS_KEY_PREVIOUS), newest first. Secrets saved under one still decrypt until startup re-encrypts them. */
export const previousKeys = (cfg: Config): Buffer[] =>
  cfg.secretsKeyPrevious
    .split(',')
    .map((x) => x.trim())
    .filter((x) => /^[0-9a-fA-F]{64}$/.test(x))
    .map((x) => Buffer.from(x, 'hex'));

/**
 * What a team secret's ciphertext is bound to. Name alone would let someone with write access to the
 * database copy one team's ciphertext onto another team's secret of the same name and have it read as
 * theirs; the team's id closes that. Secrets saved before this bound only the name: they still read
 * (`legacy`) and are re-encrypted at every start-up; SECRETS_LEGACY_READ=off then refuses the old form.
 */
export const secretAad = (orgId: string, name: string): string => `${orgId}:${name}`;

function decryptWithAny(
  keys: Buffer[],
  orgId: string,
  name: string,
  stored: string,
  allowLegacy = true,
): { plain: string; keyIndex: number; legacy: boolean } {
  for (let i = 0; i < keys.length; i++) {
    try {
      return {
        plain: decryptSecret(keys[i], secretAad(orgId, name), stored),
        keyIndex: i,
        legacy: false,
      };
    } catch {
      /* try the old binding, then the next key */
    }
    if (!allowLegacy) continue;
    try {
      return { plain: decryptSecret(keys[i], name, stored), keyIndex: i, legacy: true };
    } catch {
      /* try the next key */
    }
  }
  throw new Error('no key can read this secret');
}

/** Re-encrypts every secret that only an old key can read, under the current key. Idempotent. Run at startup. */
export async function rotateSecrets(
  db: Db,
  cfg: Config,
): Promise<{ rotated: number; unreadable: number }> {
  const key = secretsKey(cfg);
  if (!key) return { rotated: 0, unreadable: 0 };
  const keys = [key, ...previousKeys(cfg)];
  let rotated = 0,
    unreadable = 0;
  for (const r of (
    await db.query('SELECT org_id, name, ciphertext FROM secrets WHERE ciphertext IS NOT NULL')
  ).rows) {
    try {
      const { plain, keyIndex, legacy } = decryptWithAny(keys, r.org_id, r.name, r.ciphertext);
      if (keyIndex === 0 && !legacy) continue;
      await db.query(
        'UPDATE secrets SET ciphertext = $3 WHERE org_id = $1 AND name = $2 AND ciphertext = $4',
        [r.org_id, r.name, encryptSecret(key, secretAad(r.org_id, r.name), plain), r.ciphertext],
      );
      rotated++;
    } catch {
      unreadable++;
    }
  }
  return { rotated, unreadable };
}

export const secretsReady = (cfg: Config): boolean => secretsKey(cfg) !== null;

export function encryptSecret(key: Buffer, name: string, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name)); // a ciphertext copied under another name will not decrypt
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [
    'v1',
    iv.toString('base64'),
    c.getAuthTag().toString('base64'),
    ct.toString('base64'),
  ].join(':');
}

export function decryptSecret(key: Buffer, name: string, stored: string): string {
  const [v, iv, tag, ct] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('unreadable secret');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(name));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

/** Names a check uses: {{secret.X}} anywhere in its target or config, plus config.secrets (browser checks). */
export function secretRefs(target: string, config: unknown): Set<string> {
  const names = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') for (const m of v.matchAll(REF)) names.add(m[1].toUpperCase());
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(target);
  walk(config);
  const listed = (config as { secrets?: unknown } | null)?.secrets;
  const items = Array.isArray(listed)
    ? listed
    : typeof listed === 'string'
      ? listed.split(/[\s,]+/)
      : [];
  for (const n of items)
    if (typeof n === 'string' && SECRET_NAME.test(n.trim().toUpperCase()))
      names.add(n.trim().toUpperCase());
  return names;
}

/** The sentence for names the control plane cannot fill in: undefined, or kept in a system only agents can reach. */
export function unavailableSecrets(missing: string[], external: Map<string, ExternalRef>): string {
  const ext = missing.filter((n) => external.has(n));
  const undef = missing.filter((n) => !external.has(n));
  const parts: string[] = [];
  if (undef.length) parts.push(`secret ${undef.join(', ')} is not defined`);
  if (ext.length)
    parts.push(
      `secret ${ext.join(', ')} is kept in another system that only agents read, so it cannot be used here`,
    );
  return parts.join('; ');
}

/** A secret kept in another system: the agent fetches it. */
export interface ExternalRef {
  provider: string;
  reference: Record<string, unknown>;
}

/** What is known about a set of secret names. */
export interface SecretValues {
  values: Map<string, string>;
  /** names with no value here, including the ones kept in another system */
  missing: string[];
  external: Map<string, ExternalRef>;
}

export async function loadSecretValues(
  db: Pick<Db, 'query'>,
  cfg: Config,
  orgId: string,
  names: Iterable<string>,
): Promise<SecretValues> {
  const want = [...names];
  const values = new Map<string, string>();
  const external = new Map<string, ExternalRef>();
  if (!want.length) return { values, missing: [], external };
  const { rows } = await db.query<{
    name: string;
    provider: string | null;
    reference: Record<string, unknown> | null;
    ciphertext: string | null;
  }>(
    'SELECT name, provider, reference, ciphertext FROM secrets WHERE org_id = $1 AND name = ANY($2)',
    [orgId, want],
  );
  const key = secretsKey(cfg);
  const keys = key ? [key, ...previousKeys(cfg)] : [];
  for (const r of rows) {
    if (r.provider !== null)
      external.set(r.name, { provider: r.provider, reference: r.reference ?? {} });
    if (r.ciphertext === null || !keys.length) continue;
    try {
      values.set(
        r.name,
        decryptWithAny(keys, orgId, r.name, r.ciphertext, cfg.secretsLegacyRead).plain,
      );
    } catch {
      /* wrong key: counts as missing */
    }
  }
  return { values, missing: want.filter((n) => !values.has(n)), external };
}

/** Fills in stored values. A name kept in another system keeps its placeholder: the agent fills it in. */
const substitute = (v: unknown, values: Map<string, string>, keep: Set<string>): unknown => {
  if (typeof v === 'string')
    return v.replace(REF, (m, n: string) =>
      keep.has(n.toUpperCase()) ? m : (values.get(n.toUpperCase()) ?? ''),
    );
  if (Array.isArray(v)) return v.map((x) => substitute(x, values, keep));
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, values, keep)]));
  return v;
};

/** Secrets put into a check for the agent: placeholders replaced, every value as an environment variable too, and the names that are not defined. */
export function substituteSecrets(
  check: { target: string; config: unknown },
  { values, missing, external }: SecretValues,
): {
  target: string;
  config: unknown;
  env: Record<string, string>;
  missing: string[];
  external: Record<string, ExternalRef>;
} {
  if (!values.size && !missing.length)
    return { target: check.target, config: check.config, env: {}, missing: [], external: {} };
  const env: Record<string, string> = {};
  for (const [n, v] of values) env[`VANTAGEPROBE_SECRET_${n}`] = v;
  const keep = new Set(external.keys());
  return {
    target: substitute(check.target, values, keep) as string,
    config: substitute(check.config, values, keep),
    env,
    missing: missing.filter((n) => !external.has(n)),
    external: Object.fromEntries(external),
  };
}

/** Is this text the same inside a JSON string, however deep it is nested? */
const plainInJson = (s: string): boolean => JSON.stringify(s).length === s.length + 2;

/**
 * Replaces every secret value in a result with ***, so a response that echoes a token never reaches the database. Only text is changed: a
 * secret made of digits must not turn a number that happens to contain it into something that is no longer a result.
 */
export function scrubValues<T>(body: T, values: Iterable<string>): T {
  const vs = [...values].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  if (!vs.length) return body;
  const forms = [
    ...new Set(
      vs.flatMap((v) => {
        const b = Buffer.from(v, 'utf8');
        const b64 = b.toString('base64');
        return [
          v,
          JSON.stringify(v).slice(1, -1),
          encodeURIComponent(v),
          b64,
          b64.replace(/=+$/, ''),
          b.toString('base64url'),
        ];
      }),
    ),
  ];
  if (forms.every(plainInJson)) {
    const whole = JSON.stringify(body);
    if (!forms.some((f) => whole.includes(f))) return body; // nearly always: looked for once in the whole result instead of string by string
  }
  const text = (s: string): string => {
    for (const f of forms) if (s.includes(f)) s = s.split(f).join('***');
    return s;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return text(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]));
    return v;
  };
  return walk(body) as T;
}

export async function listSecrets(db: Db, orgId: string) {
  const { rows } = await db.query(
    `SELECT s.name, s.provider, s.reference, s.created_by, s.updated_by, s.updated_at,
            (SELECT count(*)::int FROM checks c WHERE c.org_id = s.org_id AND (c.config::text ~* ('secret\\.' || s.name || '($|[^A-Za-z0-9_])') OR c.target ~* ('secret\\.' || s.name || '($|[^A-Za-z0-9_])')
              OR (c.config->>'secrets') ~* ('(^|[^A-Za-z0-9_])' || s.name || '($|[^A-Za-z0-9_])'))) AS used_by
     FROM secrets s WHERE s.org_id = $1 ORDER BY s.name`,
    [orgId],
  );
  return rows as {
    name: string;
    provider: string | null;
    reference: Record<string, unknown> | null;
    created_by: string;
    updated_by: string;
    updated_at: string;
    used_by: number;
  }[];
}

export class SecretError extends Error {}

export async function putSecret(
  db: Db,
  cfg: Config,
  orgId: string,
  name: string,
  value: string,
  actor: string,
): Promise<void> {
  const key = secretsKey(cfg);
  if (!key)
    throw new SecretError(
      'Secrets are not set up: set SECRETS_KEY (64 hex characters, openssl rand -hex 32) and restart.',
    );
  name = name.trim().toUpperCase();
  if (!SECRET_NAME.test(name))
    throw new SecretError(
      'Names use letters, digits and underscores, start with a letter, and are up to 64 characters (e.g. API_TOKEN).',
    );
  if (!value) throw new SecretError('Enter a value.');
  if (Buffer.byteLength(value) > MAX_SECRET_BYTES)
    throw new SecretError('Secrets can be up to 8 KB.');
  await db.query(
    `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1,$2,$3,$4,$4)
     ON CONFLICT (org_id, name) DO UPDATE SET ciphertext = $3, provider = NULL, reference = NULL, updated_by = $4, updated_at = now()`,
    [orgId, name, encryptSecret(key, secretAad(orgId, name), value), actor],
  );
}

/** Saves a secret that lives in another system: only the provider and the reference are kept. */
export async function putExternalSecret(
  db: Db,
  orgId: string,
  name: string,
  provider: string,
  reference: unknown,
  actor: string,
): Promise<void> {
  name = name.trim().toUpperCase();
  if (!SECRET_NAME.test(name))
    throw new SecretError(
      'Names use letters, digits and underscores, start with a letter, and are up to 64 characters (e.g. API_TOKEN).',
    );
  let ref: ReturnType<typeof cleanReference>;
  try {
    ref = cleanReference(provider, reference);
  } catch (e) {
    if (e instanceof SecretReferenceError) throw new SecretError(e.message);
    throw e;
  }
  await db.query(
    `INSERT INTO secrets (org_id, name, ciphertext, provider, reference, created_by, updated_by) VALUES ($1,$2,NULL,$3,$4,$5,$5)
     ON CONFLICT (org_id, name) DO UPDATE SET ciphertext = NULL, provider = $3, reference = $4, updated_by = $5, updated_at = now()`,
    [orgId, name, provider, JSON.stringify(ref), actor],
  );
}

export async function deleteSecret(db: Db, orgId: string, name: string): Promise<boolean> {
  return (
    ((
      await db.query('DELETE FROM secrets WHERE org_id = $1 AND name = $2', [
        orgId,
        name.trim().toUpperCase(),
      ])
    ).rowCount ?? 0) > 0
  );
}
