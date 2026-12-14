import type { Db } from './db';
import { loadVars, effectiveSecretRefs, varRefs } from './variables';

/** One thing a check depends on, and whether it exists. */
export interface Use {
  name: string;
  defined: boolean;
  /** A secret whose value lives in another system and is fetched by the agent. */
  external?: boolean;
  /** Where the check picked it up: the test that names it, the check's own settings, or the team's browser defaults. */
  via?: ('test' | 'check' | 'team')[];
}

/** What a check is built from: its test, the variables and secrets it names, and a saved proxy. */
export interface CheckUses {
  test: Use | null;
  vars: Use[];
  secrets: Use[];
  proxy: Use | null;
}

const byName = (a: Use, b: Use) => a.name.localeCompare(b.name);

/**
 * Works out what a check uses, from the same places a run reads them: the target and settings (including
 * names that only appear inside a variable's value), the secrets its test names, the extra secrets listed
 * on the check, and a proxy chosen by name. `testSecrets` and `hasTest` come from the tests repository.
 */
export async function checkUses(
  db: Db,
  orgId: string,
  c: {
    target: string;
    config: Record<string, unknown> | null;
    environment_id?: string | null;
  },
  repo: {
    testSecrets: Set<string>;
    hasTest: (path: string) => boolean;
    /** The team's browser settings, which a browser check passes on too: a secret named in one is used without the check saying so. */
    teamSettings?: Record<string, unknown> | null;
  },
): Promise<CheckUses> {
  const config = c.config ?? {};
  const { vars } = await loadVars(db, orgId, c.environment_id ?? null);
  const secretRows = (
    await db.query('SELECT name, provider FROM secrets WHERE org_id = $1', [orgId])
  ).rows as { name: string; provider: string | null }[];
  const secretMap = new Map(secretRows.map((r) => [r.name, r]));
  const own = await effectiveSecretRefs(db, orgId, { ...c, config });
  const team = new Set<string>();
  if (repo.teamSettings)
    for (const v of Object.values(repo.teamSettings))
      for (const m of String(v).matchAll(/\{\{\s*secret\.([A-Za-z0-9_]+)\s*\}\}/g)) team.add(m[1]);
  const names = new Set<string>([...own, ...repo.testSecrets, ...team]);
  const spec = typeof config.spec === 'string' && config.spec ? config.spec : '';
  const proxyName =
    typeof config.proxy === 'string' && config.proxy.startsWith('@') ? config.proxy.slice(1) : '';
  const proxy = proxyName
    ? {
        name: `@${proxyName}`,
        defined:
          ((
            await db.query('SELECT 1 FROM proxy_profiles WHERE org_id = $1 AND name = $2', [
              orgId,
              proxyName,
            ])
          ).rowCount ?? 0) > 0,
      }
    : null;
  return {
    test: spec ? { name: spec, defined: repo.hasTest(spec) } : null,
    vars: [...varRefs(c.target, config)]
      .map((name) => ({ name, defined: vars.has(name) }))
      .sort(byName),
    secrets: [...names]
      .map((name) => ({
        name,
        defined: secretMap.has(name),
        external: !!secretMap.get(name)?.provider,
        via: [
          ...(repo.testSecrets.has(name) ? (['test'] as const) : []),
          ...(own.has(name) ? (['check'] as const) : []),
          ...(team.has(name) ? (['team'] as const) : []),
        ],
      }))
      .sort(byName),
    proxy,
  };
}

/** True when there is anything to show. */
export const hasUses = (u: CheckUses | null | undefined): u is CheckUses =>
  !!u && !!(u.test || u.vars.length || u.secrets.length || u.proxy);

/** What a test's files name: the variables and secrets, and whether each exists. Its own tests and proxy are not part of it. */
export async function testUses(
  db: Db,
  orgId: string,
  texts: string[],
  secretNames: Set<string>,
): Promise<CheckUses> {
  const { vars } = await loadVars(db, orgId, null);
  const known = new Map(
    (
      (await db.query('SELECT name, provider FROM secrets WHERE org_id = $1', [orgId])).rows as {
        name: string;
        provider: string | null;
      }[]
    ).map((r) => [r.name, r]),
  );
  const names = new Set<string>();
  for (const t of texts) for (const n of varRefs(t, null)) names.add(n);
  return {
    test: null,
    vars: [...names].map((name) => ({ name, defined: vars.has(name) })).sort(byName),
    secrets: [...secretNames]
      .map((name) => ({ name, defined: known.has(name), external: !!known.get(name)?.provider }))
      .sort(byName),
    proxy: null,
  };
}
