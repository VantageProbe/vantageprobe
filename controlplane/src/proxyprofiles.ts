import type { Db } from './db';

/** A check says `@name` in its proxy field to use one of these. */
export const PROXY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class ProxyProfileError extends Error {}

/** Whether a proxy setting is something an agent can use: a URL (which may name a secret for the password). */
export function validProxyUrl(url: string): boolean {
  try {
    const u = new URL(url.replace(/\{\{\s*secret\.[A-Za-z0-9_]+\s*\}\}/g, 'x'));
    return ['http:', 'https:', 'socks5:'].includes(u.protocol) && !!u.hostname;
  } catch {
    return false;
  }
}

export interface ProxyProfile {
  name: string;
  url: string;
  updated_by: string | null;
  updated_at: string;
  used_by: number;
}

export async function listProxyProfiles(db: Db, orgId: string): Promise<ProxyProfile[]> {
  const { rows } = await db.query(
    `SELECT p.name, p.url, p.updated_by, p.updated_at,
            (SELECT count(*) FROM checks c WHERE c.org_id = p.org_id AND c.config->>'proxy' = '@' || p.name)::int AS used_by
       FROM proxy_profiles p WHERE p.org_id = $1 ORDER BY lower(p.name)`,
    [orgId],
  );
  return rows as ProxyProfile[];
}

export async function putProxyProfile(
  db: Db,
  orgId: string,
  name: string,
  url: string,
  actor: string,
): Promise<void> {
  name = name.trim();
  url = url.trim();
  if (!PROXY_NAME.test(name))
    throw new ProxyProfileError(
      'A proxy name is 1 to 64 letters, digits, dots, dashes or underscores.',
    );
  if (!validProxyUrl(url))
    throw new ProxyProfileError(
      'A proxy is a URL like http://proxy.corp:3128 or socks5://proxy:1080. It may use {{secret.NAME}} for the password.',
    );
  await db.query(
    `INSERT INTO proxy_profiles (org_id, name, url, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, name) DO UPDATE SET url = $3, updated_by = $4, updated_at = now()`,
    [orgId, name, url, actor],
  );
}

export async function deleteProxyProfile(db: Db, orgId: string, name: string): Promise<void> {
  const used = (
    await db.query(
      `SELECT count(*)::int AS n FROM checks WHERE org_id = $1 AND config->>'proxy' = '@' || $2::text`,
      [orgId, name],
    )
  ).rows[0].n as number;
  if (used)
    throw new ProxyProfileError(
      `${used} check${used === 1 ? ' uses' : 's use'} this proxy. Point ${used === 1 ? 'it' : 'them'} elsewhere first.`,
    );
  await db.query('DELETE FROM proxy_profiles WHERE org_id = $1 AND name = $2', [orgId, name]);
}

/** The proxy a check names with `@name`, or undefined when it names none that exists. */
export async function proxyByName(
  db: Pick<Db, 'query'>,
  orgId: string,
  name: string,
): Promise<string | undefined> {
  const { rows } = await db.query(
    'SELECT url FROM proxy_profiles WHERE org_id = $1 AND name = $2',
    [orgId, name],
  );
  return rows[0]?.url as string | undefined;
}
