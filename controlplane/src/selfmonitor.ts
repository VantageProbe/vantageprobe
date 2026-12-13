import { randomBytes } from 'node:crypto';
import { asSystem, type Db } from './db';

/**
 * VantageProbe watching itself: two checks of its own address, a real-user site for its own pages and an entry in the apps people use, so a new install has
 * something real to look at and a broken deployment is noticed by the thing that is deployed. Made once on a fresh install (when PUBLIC_URL says what the
 * address is), or when an administrator asks. Nothing here is made twice, and nothing the person deleted comes back by itself.
 */
export const SELF_RUM_NAME = 'VantageProbe (this server)';
const FLAG = 'self_monitoring';

/** The part of an address monitoring needs: where it is and what it is called. Only plain http(s) with no sign-in in it. */
export function selfTarget(raw: string): { origin: string; host: string; hostPort: string } | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
  return { origin: u.origin, host: u.hostname.toLowerCase(), hostPort: u.host.toLowerCase() };
}

/** An address only the machine it names can reach: monitoring it from an agent elsewhere would fail for no reason. */
export const isLoopback = (raw: string): boolean => {
  const t = selfTarget(raw);
  return !t || /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/.test(t.host);
};

export interface SelfMonitoring {
  created: string[];
  existing: string[];
}

const CHECKS = (origin: string) =>
  [
    {
      slug: 'vantageprobe-ready',
      name: 'VantageProbe is ready',
      target: `${origin}/readyz`,
      config: { expect_status: 200 },
    },
    {
      slug: 'vantageprobe-sign-in',
      name: 'VantageProbe sign-in page loads',
      target: `${origin}/login`,
      config: { expect_status: 200, body_contains: 'Sign in' },
    },
  ] as const;

export async function setUpSelfMonitoring(db: Db, address: string): Promise<SelfMonitoring> {
  const t = selfTarget(address);
  if (!t)
    throw new Error(
      'That is not an address to monitor (use http:// or https://, with no user name or password in it).',
    );
  const out: SelfMonitoring = { created: [], existing: [] };
  await asSystem(async () => {
    for (const c of CHECKS(t.origin)) {
      const r = await db.query(
        `INSERT INTO checks (slug, name, type, target, config, interval_seconds, timeout_seconds)
         VALUES ($1, $2, 'http', $3, $4, 60, 30) ON CONFLICT DO NOTHING RETURNING id`,
        [c.slug, c.name, c.target, JSON.stringify(c.config)],
      );
      (r.rowCount ? out.created : out.existing).push(c.name);
    }
    const site = await db.query(
      `INSERT INTO rum_sites (org_id, name, key, origins) VALUES (default_org(), $1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING id`,
      [SELF_RUM_NAME, randomBytes(18).toString('base64url'), [t.hostPort]],
    );
    (site.rowCount ? out.created : out.existing).push('Real-user site for its own pages');
    const app = await db.query(
      `INSERT INTO endpoint_apps (org_id, domain, label, created_by) VALUES (default_org(), $1, 'VantageProbe', 'system')
       ON CONFLICT (org_id, domain) DO NOTHING RETURNING domain`,
      [t.host],
    );
    (app.rowCount ? out.created : out.existing).push('App people use');
    await db.query(`INSERT INTO install_flags (name) VALUES ($1) ON CONFLICT DO NOTHING`, [FLAG]);
  });
  await loadSelfRum(db);
  return out;
}

/** A brand-new install: nobody has signed in, nothing has been made, and this has not been done before. Asked before the first administrator is made. */
export async function isFreshInstall(db: Db): Promise<boolean> {
  const r = await asSystem(() =>
    db.query(
      `SELECT NOT EXISTS (SELECT 1 FROM users) AND NOT EXISTS (SELECT 1 FROM checks)
          AND NOT EXISTS (SELECT 1 FROM install_flags WHERE name = $1) AS fresh`,
      [FLAG],
    ),
  );
  return r.rows[0]?.fresh === true;
}

export const selfMonitoringDone = async (db: Db): Promise<boolean> =>
  !!(await asSystem(() => db.query('SELECT 1 FROM install_flags WHERE name = $1', [FLAG])))
    .rowCount;

/** The key of the real-user site for VantageProbe's own pages, once it exists: every page then carries the snippet. Kept here so a page does not ask the database. */
export const selfRum: { key: string } = { key: '' };

export async function loadSelfRum(db: Db): Promise<void> {
  const r = await asSystem(() =>
    db.query('SELECT key FROM rum_sites WHERE name = $1 AND enabled ORDER BY created_at LIMIT 1', [
      SELF_RUM_NAME,
    ]),
  );
  selfRum.key = (r.rows[0]?.key as string | undefined) ?? '';
}
