import type { Db } from './db';
import type { Config } from './config';
import {
  type ExternalRef,
  type SecretValues,
  loadSecretValues,
  secretRefs,
  substituteSecrets,
} from './secrets';
import { deployedSecretRefs } from './testsecrets';
import { proxyByName } from './proxyprofiles';
import { type BrowserSettings, jobConfig, teamBrowserSettings } from './browsersettings';

/**
 * Variables and environments. {{var.NAME}} in a check's target or config is replaced, when an agent
 * leases the job,
 * by the check's environment's value for NAME, or the default value if that environment does not
 * override it.
 * Values are plain and visible (use secrets for passwords). A value may contain {{secret.NAME}};
 * variables do not nest.
 * Browser checks also get every variable as VANTAGEPROBE_VAR_<name> and the environment name as
 * VANTAGEPROBE_ENV.
 */
export const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
export const MAX_VAR_BYTES = 4000;
const REF = /\{\{\s*var\.([A-Za-z][A-Za-z0-9_]{0,63})\s*\}\}/g;

export function varRefs(target: string, config: unknown): Set<string> {
  const names = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') for (const m of v.matchAll(REF)) names.add(m[1]);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(target);
  walk(config);
  return names;
}

export const substituteVars = (v: unknown, vars: Map<string, string>): unknown => {
  if (typeof v === 'string') return v.replace(REF, (_m, n: string) => vars.get(n) ?? '');
  if (Array.isArray(v)) return v.map((x) => substituteVars(x, vars));
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteVars(x, vars)]));
  return v;
};

/** Every variable as this environment sees it: its own override, otherwise the default. */
export async function loadVars(
  db: Pick<Db, 'query'>,
  orgId: string,
  envId: string | null,
): Promise<{ vars: Map<string, string>; envName: string | null }> {
  const { rows } = await db.query(
    `SELECT name, value, env_id FROM variables WHERE org_id = $1 AND (env_id IS NULL OR env_id = $2) ORDER BY (env_id IS NOT NULL)`,
    [orgId, envId],
  );
  const vars = new Map<string, string>();
  for (const r of rows) vars.set(r.name, r.value); // defaults first, then overrides replace them
  const envName = envId
    ? ((
        await db.query('SELECT name FROM environments WHERE id = $1 AND org_id = $2', [
          envId,
          orgId,
        ])
      ).rows[0]?.name ?? null)
    : null;
  return { vars, envName };
}

/** Secret names a check ends up using, including ones that only appear inside a variable's value. */
export async function effectiveSecretRefs(
  db: Db,
  orgId: string,
  check: { target: string; config: unknown; environment_id?: string | null },
): Promise<Set<string>> {
  if (!varRefs(check.target, check.config).size) return secretRefs(check.target, check.config);
  const { vars } = await loadVars(db, orgId, check.environment_id ?? null);
  return secretRefs(
    substituteVars(check.target, vars) as string,
    substituteVars(check.config, vars),
  );
}

export class VariableError extends Error {}

export interface VarRow {
  name: string;
  default: string;
  overrides: Record<string, string>;
  used_by: string[];
  updated_by: string;
  updated_at: string;
}

export async function listVariables(
  db: Db,
  orgId: string,
): Promise<{ environments: { id: string; name: string; checks: number }[]; variables: VarRow[] }> {
  const environments = (
    await db.query(
      `SELECT e.id, e.name, (SELECT count(*)::int FROM checks c WHERE c.environment_id = e.id) AS checks FROM environments e WHERE e.org_id = $1 ORDER BY e.position, lower(e.name)`,
      [orgId],
    )
  ).rows;
  const rows = (
    await db.query(
      'SELECT name, value, env_id, updated_by, updated_at FROM variables WHERE org_id = $1 ORDER BY lower(name)',
      [orgId],
    )
  ).rows;
  const users = (
    await db.query(`SELECT name, config::text AS cfg, target FROM checks WHERE org_id = $1`, [
      orgId,
    ])
  ).rows;
  const byName = new Map<string, VarRow>();
  for (const r of rows) {
    const v: VarRow = byName.get(r.name) ?? {
      name: r.name,
      default: '',
      overrides: {},
      used_by: [],
      updated_by: r.updated_by,
      updated_at: r.updated_at,
    };
    if (r.env_id) v.overrides[r.env_id] = r.value;
    else v.default = r.value;
    if (new Date(r.updated_at) > new Date(v.updated_at)) {
      v.updated_by = r.updated_by;
      v.updated_at = r.updated_at;
    }
    byName.set(r.name, v);
  }
  for (const c of users) {
    const refs = varRefs(c.target, JSON.parse(c.cfg ?? '{}'));
    for (const n of refs) byName.get(n)?.used_by.push(c.name);
  }
  return { environments, variables: [...byName.values()] };
}

async function checkValue(db: Db, orgId: string, value: string) {
  if (!value.length) throw new VariableError('Enter a value.');
  if (Buffer.byteLength(value) > MAX_VAR_BYTES)
    throw new VariableError('Values can be up to 4 KB.');
  const refs = [...secretRefs(value, null)];
  if (refs.length) {
    const have = new Set(
      (
        await db.query('SELECT name FROM secrets WHERE org_id = $1 AND name = ANY($2)', [
          orgId,
          refs,
        ])
      ).rows.map((r) => r.name),
    );
    const missing = refs.filter((n) => !have.has(n));
    if (missing.length)
      throw new VariableError(
        `Unknown secret: ${missing.join(', ')}. Create it in the Library first.`,
      );
  }
}

/** Sets a variable's default (envId null) or its override for one environment. A new variable starts with its default. */
export async function setVariable(
  db: Db,
  orgId: string,
  name: string,
  envId: string | null,
  value: string,
  actor: string,
): Promise<void> {
  if (!VAR_NAME.test(name))
    throw new VariableError(
      'Names use letters, digits and underscores, start with a letter, and are up to 64 characters (e.g. baseUrl).',
    );
  await checkValue(db, orgId, value);
  if (envId) {
    if (
      !(await db.query('SELECT 1 FROM environments WHERE id = $1 AND org_id = $2', [envId, orgId]))
        .rowCount
    )
      throw new VariableError('Unknown environment.');
    if (
      !(
        await db.query(
          'SELECT 1 FROM variables WHERE org_id = $1 AND name = $2 AND env_id IS NULL',
          [orgId, name],
        )
      ).rowCount
    )
      throw new VariableError(`Give ${name} a default value first.`);
    await db.query(
      `INSERT INTO variables (org_id, name, env_id, value, updated_by) VALUES ($1,$2,$3,$4,$5)
                    ON CONFLICT (org_id, name, env_id) WHERE env_id IS NOT NULL DO UPDATE SET value = $4, updated_by = $5, updated_at = now()`,
      [orgId, name, envId, value, actor],
    );
  } else {
    await db.query(
      `INSERT INTO variables (org_id, name, env_id, value, updated_by) VALUES ($1,$2,NULL,$3,$4)
                    ON CONFLICT (org_id, name) WHERE env_id IS NULL DO UPDATE SET value = $3, updated_by = $4, updated_at = now()`,
      [orgId, name, value, actor],
    );
  }
}

/** Removes one environment's override (back to the default), or with no environment the whole variable. */
export async function clearVariable(
  db: Db,
  orgId: string,
  name: string,
  envId: string | null,
): Promise<boolean> {
  const r = envId
    ? await db.query('DELETE FROM variables WHERE org_id = $1 AND name = $2 AND env_id = $3', [
        orgId,
        name,
        envId,
      ])
    : await db.query('DELETE FROM variables WHERE org_id = $1 AND name = $2', [orgId, name]);
  return (r.rowCount ?? 0) > 0;
}

export async function createEnvironment(db: Db, orgId: string, name: string): Promise<string> {
  name = name.trim();
  if (!ENV_NAME.test(name))
    throw new VariableError(
      'Environment names are up to 40 letters, digits, spaces, dots, dashes or underscores (e.g. staging).',
    );
  try {
    return (
      await db.query(
        `INSERT INTO environments (org_id, name, position) VALUES ($1,$2,(SELECT COALESCE(max(position), 0) + 1 FROM environments WHERE org_id = $1)) RETURNING id`,
        [orgId, name],
      )
    ).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      throw new VariableError(`There is already an environment called ${name}.`);
    throw e;
  }
}

export async function renameEnvironment(
  db: Db,
  orgId: string,
  id: string,
  name: string,
): Promise<void> {
  name = name.trim();
  if (!ENV_NAME.test(name))
    throw new VariableError(
      'Environment names are up to 40 letters, digits, spaces, dots, dashes or underscores.',
    );
  try {
    await db.query('UPDATE environments SET name = $3 WHERE id = $1 AND org_id = $2', [
      id,
      orgId,
      name,
    ]);
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      throw new VariableError(`There is already an environment called ${name}.`);
    throw e;
  }
}

/** Refuses while checks use the environment: removing it would quietly switch them to default values. */
export async function deleteEnvironment(db: Db, orgId: string, id: string): Promise<void> {
  const n = (
    await db.query(
      'SELECT count(*)::int AS n FROM checks WHERE environment_id = $1 AND org_id = $2',
      [id, orgId],
    )
  ).rows[0].n;
  if (n)
    throw new VariableError(
      `${n} check${n === 1 ? ' uses' : 's use'} this environment. Change ${n === 1 ? 'its' : 'their'} environment first.`,
    );
  await db.query('DELETE FROM environments WHERE id = $1 AND org_id = $2', [id, orgId]);
}

export async function environmentByName(
  db: Db,
  orgId: string,
  name: string,
): Promise<string | null> {
  return (
    (
      await db.query('SELECT id FROM environments WHERE org_id = $1 AND lower(name) = lower($2)', [
        orgId,
        name.trim(),
      ])
    ).rows[0]?.id ?? null
  );
}

/**
 * What a team's jobs are filled in with: its variables, secrets, saved proxies and browser defaults. Each is read from the database at most
 * once for as long as the object lives, which is one request: handing out or taking in fifty jobs reads them once, not fifty times.
 */
export class TeamValues {
  private envs = new Map<string, ReturnType<typeof loadVars>>();
  private proxies = new Map<string, Promise<string | undefined>>();
  private settings?: Promise<BrowserSettings>;
  private slug?: Promise<string>;
  private known = new Map<string, { value?: string; external?: ExternalRef }>();

  constructor(
    readonly db: Pick<Db, 'query'>,
    readonly cfg: Config,
    readonly orgId: string,
  ) {}

  vars(envId: string | null): ReturnType<typeof loadVars> {
    const key = envId ?? '';
    const got = this.envs.get(key) ?? loadVars(this.db, this.orgId, envId);
    this.envs.set(key, got);
    return got;
  }

  proxy(name: string): Promise<string | undefined> {
    const got = this.proxies.get(name) ?? proxyByName(this.db, this.orgId, name);
    this.proxies.set(name, got);
    return got;
  }

  browserSettings(): Promise<BrowserSettings> {
    this.settings ??= teamBrowserSettings(this.db, this.orgId);
    return this.settings;
  }

  orgSlug(): Promise<string> {
    this.slug ??= this.db
      .query<{ slug: string }>('SELECT slug FROM orgs WHERE id = $1', [this.orgId])
      .then((r) => r.rows[0]?.slug ?? '');
    return this.slug;
  }

  /** The values of these secrets. Ask for the names of several jobs together first: what is known already is not read again. */
  async secrets(names: Iterable<string>): Promise<SecretValues> {
    const want = [...new Set(names)];
    const unread = want.filter((n) => !this.known.has(n));
    if (unread.length) {
      const got = await loadSecretValues(this.db, this.cfg, this.orgId, unread);
      for (const n of unread)
        this.known.set(n, { value: got.values.get(n), external: got.external.get(n) });
    }
    const values = new Map<string, string>();
    const external = new Map<string, ExternalRef>();
    for (const n of want) {
      const k = this.known.get(n);
      if (k?.value !== undefined) values.set(n, k.value);
      if (k?.external) external.set(n, k.external);
    }
    return { values, missing: want.filter((n) => !values.has(n)), external };
  }
}

interface JobCheck {
  type: string;
  target: string;
  config: unknown;
  environment_id?: string | null;
}

/**
 * The first half of filling in a job: the defaults the check leaves open, its variables and its saved proxy. `named` are the secrets a
 * browser test refers to in its own steps. What is still a placeholder after this is a secret.
 */
async function fillIn(team: TeamValues, check: JobCheck) {
  const browser = check.type === 'browser';
  let target = check.target;
  let config = check.config;
  let missingVars: string[] = [];
  const env: Record<string, string> = {};
  const refs = varRefs(target, config);
  if (refs.size || browser) {
    const { vars, envName } = await team.vars(check.environment_id ?? null);
    if (refs.size) {
      missingVars = [...refs].filter((n) => !vars.has(n));
      target = substituteVars(target, vars) as string;
      config = substituteVars(config, vars);
    }
    if (browser) {
      // tests read process.env.VANTAGEPROBE_VAR_baseUrl (and the upper-case twin) and
      // process.env.VANTAGEPROBE_ENV
      let n = 0;
      for (const [k, val] of vars) {
        if (++n > 200) break;
        env[`VANTAGEPROBE_VAR_${k}`] = val;
        if (k.toUpperCase() !== k) env[`VANTAGEPROBE_VAR_${k.toUpperCase()}`] = val;
      }
      env.VANTAGEPROBE_ENV = envName ?? 'default';
    }
  }
  // a proxy named with @ is the team's saved proxy; it is filled in before secrets so its password can be one
  const px = (config as { proxy?: unknown } | null)?.proxy;
  if (typeof px === 'string' && px.startsWith('@')) {
    const url = await team.proxy(px.slice(1));
    if (url) config = { ...(config as Record<string, unknown>), proxy: url };
    else missingVars.push(`proxy ${px}`);
  }
  // a browser test says which secrets it uses in its own steps; the check does not have to repeat them
  let named: Set<string> = new Set();
  const spec = (config as { spec?: unknown } | null)?.spec;
  if (browser && typeof spec === 'string' && spec) {
    const slug = await team.orgSlug();
    if (slug) named = await deployedSecretRefs(team.cfg, slug, spec);
  }
  return { target, config, env, missingVars, named };
}

/**
 * The check as the agent runs it. What the check does not say is filled in: the network path (and the proxy, when there is one) is part of
 * every check that has one, and a web check gets the team's defaults for how it runs, so the agent needs no setting to be on.
 */
async function withDefaults<T extends JobCheck>(team: TeamValues, check: T): Promise<T> {
  const web = check.type === 'browser' || check.type === 'http' || check.type === 'api';
  return {
    ...check,
    config: jobConfig(
      check.type,
      check.config as Record<string, unknown>,
      web ? await team.browserSettings() : null,
    ),
  };
}

/**
 * What a result is read with: the check's address and settings as the agent had them, except that secrets are still placeholders, and the
 * name of every secret the job was given, wherever it is named: the check, a variable, a team default, a saved proxy or the browser test.
 */
export async function jobFacts(
  team: TeamValues,
  check: JobCheck,
): Promise<{ target: string; config: unknown; secrets: Set<string> }> {
  const f = await fillIn(team, await withDefaults(team, check));
  return {
    target: f.target,
    config: f.config,
    secrets: new Set([...secretRefs(f.target, f.config), ...f.named]),
  };
}

/** What an agent receives for a job: variables first, then secrets (so a variable may point at a secret). */
export interface ResolvedJob {
  target: string;
  config: unknown;
  env: Record<string, string>;
  missing: string[];
  external: Record<string, ExternalRef>;
  missingVars: string[];
}

/** What an agent receives for the jobs it leases, in the same order: defaults, variables, proxies and secrets filled in. */
export async function resolveJobs(team: TeamValues, checks: JobCheck[]): Promise<ResolvedJob[]> {
  const filled = [];
  for (const c of checks) filled.push(await fillIn(team, await withDefaults(team, c)));
  await team.secrets(filled.flatMap((f) => [...secretRefs(f.target, f.config), ...f.named])); // one read for all of them
  const out: ResolvedJob[] = [];
  for (const f of filled) out.push(await fillSecrets(team, f));
  return out;
}

/** The second half: secrets in place of their placeholders. */
async function fillSecrets(
  team: TeamValues,
  f: Awaited<ReturnType<typeof fillIn>>,
): Promise<ResolvedJob> {
  const names = new Set([...secretRefs(f.target, f.config), ...f.named]);
  const s = substituteSecrets(f, await team.secrets(names));
  return {
    target: s.target,
    config: s.config,
    env: { ...f.env, ...s.env },
    missing: s.missing,
    external: s.external,
    missingVars: f.missingVars,
  };
}

/** One check filled in on its own, with the configuration the caller already settled (the recorder, which has no job). */
export async function resolveJob(
  db: Db,
  cfg: Config,
  orgId: string,
  check: JobCheck,
): Promise<ResolvedJob> {
  const team = new TeamValues(db, cfg, orgId);
  return fillSecrets(team, await fillIn(team, check));
}
