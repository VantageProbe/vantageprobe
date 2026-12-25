import { Pool, type PoolClient } from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..', '..'); // dist/src -> controlplane/

/**
 * Which team the current request may see. A request starts with none (system access: sign-in, agent
 * token lookup),
 * and once it is authenticated the route hooks call setScopeOrg(). From then on every query of that
 * request runs as
 * the restricted role vantageprobe_app with app.org_id set, so Postgres row-level security (migration
 * 011) hides other
 * teams' rows even if a query forgets its own filter. Code outside a request (scheduler,
 * migrations) is not scoped.
 */
interface Scope {
  org: string | null;
  groups?: string[] | null;
}
const scope = new AsyncLocalStorage<Scope>();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fastify onRequest hook: gives each request its own (initially unscoped) scope. */
export const scopeHook = (_req: unknown, _reply: unknown, done: () => void) => {
  scope.run({ org: null }, done);
};
/** Narrows the rest of this request to one team. */
export function setScopeOrg(org: string, groups: string[] | null = null): void {
  if (!UUID.test(org)) throw new Error('invalid team id');
  const s = scope.getStore();
  if (s) {
    s.org = org;
    s.groups = groups;
  }
}
/** Runs fn with full access, for the few places that must look across teams (site administration, deleting a team). */
export const asSystem = <T>(fn: () => Promise<T>): Promise<T> => scope.run({ org: null }, fn);
/** Runs fn as one team, whatever scope it is called from: for work done for several requests at once, or after its request has ended. */
export const asTeam = <T>(org: string, fn: () => Promise<T>): Promise<T> => {
  if (!UUID.test(org)) throw new Error('invalid team id');
  return scope.run({ org }, fn);
};

const TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTER = (org: string, groups?: string[] | null) => {
  // the id goes into a SET statement, which cannot take a bound parameter, so anything but a UUID
  // is refused here rather than trusted
  if (!TEAM_ID.test(org)) throw new Error('refusing to scope a connection to an invalid team id');
  return `SET ROLE vantageprobe_app; SET app.org_id = '${org}'; ${groups ? `SET app.groups = '${JSON.stringify(groups).replace(/'/g, "''")}'` : 'RESET app.groups'}`;
};
const LEAVE = 'RESET ROLE; RESET app.org_id; RESET app.groups';

/**
 * A pooled connection remembers which team (if any) it was last switched to (`_ctx`). A request for
 * the same team reuses it as it is,
 * so the common case (one team, or a run of requests for the same team) costs no extra round trips;
 * a request for another team
 * switches it first, and anything that must run unscoped switches it back first. Nothing ever runs
 * on a connection whose tag it
 * has not checked. (null: known unscoped; a team key: switched to that team; undefined: unknown, so
 * reset before use.)
 */
type Tagged = PoolClient & { _ctx?: string | null };
const ctxKey = (org: string, groups?: string[] | null) =>
  `${org}|${groups ? JSON.stringify(groups) : ''}`;
const enter = async (c: Tagged, org: string, groups?: string[] | null) => {
  const k = ctxKey(org, groups);
  if (c._ctx === k) return;
  c._ctx = undefined; // unknown until the switch has succeeded
  await c.query(ENTER(org, groups));
  c._ctx = k;
};
const leave = async (c: Tagged) => {
  if (c._ctx === null) return; // known to be unscoped; a new connection, or one whose last switch failed, is of unknown state and is reset
  c._ctx = undefined;
  await c.query(LEAVE);
  c._ctx = null;
};

export class ScopedPool extends Pool {
  /** True once migration 011 has set up the restricted role. */
  rls = false;

  constructor(config: ConstructorParameters<typeof Pool>[0]) {
    super(config);
    // Wrapped here rather than overridden, so pg's own (many) overloads and types stay exactly as
    // they were.
    const connect = this.connect.bind(this) as (...a: unknown[]) => unknown;
    const rawConnect = () => connect() as Promise<Tagged>;

    this.query = ((...args: unknown[]) => {
      const org = scope.getStore()?.org;
      const groups = scope.getStore()?.groups;
      return (async () => {
        const client = await rawConnect();
        try {
          if (this.rls && org) await enter(client, org, groups);
          else await leave(client);
          return await (client.query as (...a: unknown[]) => Promise<unknown>).apply(client, args);
        } finally {
          client.release();
        }
      })();
    }) as unknown as typeof this.query;

    this.connect = ((...args: unknown[]) => {
      if (args.length) {
        // callback form (used by pg internally): unscoped, so a connection still switched to a team
        // is switched back first
        const cb = args[args.length - 1] as (
          err: Error | undefined,
          client?: Tagged,
          done?: (e?: Error | boolean) => void,
        ) => void;
        return connect(
          ...args.slice(0, -1),
          (err: Error | undefined, client?: Tagged, done?: (e?: Error | boolean) => void) => {
            if (err || !client) return cb(err, client, done);
            leave(client).then(
              () => cb(undefined, client, done),
              (e) => {
                done?.(e as Error);
                cb(e as Error);
              },
            );
          },
        );
      }
      return (async () => {
        const client = await rawConnect();
        const org = scope.getStore()?.org;
        const groups = scope.getStore()?.groups;
        try {
          if (this.rls && org) await enter(client, org, groups);
          else await leave(client);
        } catch (e) {
          client.release(e as Error);
          throw e;
        }
        return client;
      })();
    }) as unknown as typeof this.connect;
  }
}

export type Db = ScopedPool;

/** Runs fn in a transaction of its own: committed when it returns, rolled back when it throws. */
export async function inTransaction<T>(
  db: Pick<Db, 'connect'>,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/**
 * `statementTimeoutMs` (DB_STATEMENT_TIMEOUT_MS, off by default) cancels any one statement that runs longer. Connections are probed with TCP
 * keep-alive so one a firewall dropped silently is noticed, and a request waits at most 15 s for a free connection instead of for ever.
 */
export function connect(url: string, max = 20, statementTimeoutMs = 0): ScopedPool {
  const pool = new ScopedPool({
    connectionString: url,
    max,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: 15_000,
    ...(statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
  });
  // An idle client that loses its connection (Postgres restart, failover, a proxy timing it out)
  // makes the pool
  // emit 'error'. Unhandled, that crashes the process; handled, the pool drops the client and
  // reconnects.
  pool.on('error', (err) => {
    console.error(`database connection lost: ${err.message}`);
  });
  return pool;
}

/** Applies migrations/*.sql in name order, once each, under an advisory lock. */
export async function migrate(pool: ScopedPool): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const dir = path.join(root, 'migrations');
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const f of files) {
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [f]);
      if (done.rowCount) continue;
      await client.query('BEGIN');
      try {
        // Fail fast on contested DDL during a rolling upgrade instead of stalling writers.
        // SET LOCAL so the timeout ends with this transaction and never leaks into the pool.
        await client.query(`SET LOCAL lock_timeout = '5s'`);
        await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        applied.push(f);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    // Belt and braces: never return a migrate client to the pool with a session lock_timeout.
    await client.query('RESET lock_timeout').catch(() => undefined);
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => undefined);
    client.release();
  }
  pool.rls = await rlsAvailable(pool);
  if (!pool.rls)
    console.warn(
      'row-level security is not active: team isolation relies on query filters only (see migration 011)',
    );
  return applied;
}

/**
 * Creates (or re-syncs the password of) the login role the control plane runs as, from the user and password in DATABASE_URL, and grants it
 * the two runtime group roles. Runs on the owner connection after the migrations, so the bundled stack can run least-privileged with nothing
 * to set up by hand (docs/operations.md). Idempotent, and the password is never logged.
 */
export async function provisionRuntimeRole(admin: Pool, runtimeUrl: string): Promise<string> {
  const u = new URL(runtimeUrl);
  const name = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name))
    throw new Error('the runtime database user name must be lower-case letters, digits and _');
  if (!password) throw new Error('the runtime database user needs a password in DATABASE_URL');
  // The statements are written by Postgres's format(), which quotes the name and the password; nothing is spliced into SQL here.
  const stmts = await admin.query(
    `SELECT format(CASE WHEN EXISTS (SELECT FROM pg_roles WHERE rolname = $1::text) THEN 'ALTER ROLE %I LOGIN PASSWORD %L' ELSE 'CREATE ROLE %I LOGIN PASSWORD %L' END, $1::text, $2::text) AS q
     UNION ALL SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), $1::text)
     UNION ALL SELECT format('GRANT vantageprobe_system TO %I', $1::text)
     UNION ALL SELECT format('GRANT vantageprobe_app TO %I WITH INHERIT FALSE, SET TRUE', $1::text)`,
    [name, password],
  );
  for (const r of stmts.rows) await admin.query(r.q);
  return name;
}

/** Looks at this pool's connection and records whether row-level security is active for it (a pool that did not run the migrations calls this itself). */
export async function detectRls(pool: ScopedPool): Promise<boolean> {
  pool.rls = await rlsAvailable(pool);
  return pool.rls;
}

/** True when the restricted role exists and this connection may switch to it. */
async function rlsAvailable(pool: ScopedPool): Promise<boolean> {
  const client = await pool.connect();
  try {
    if (!(await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'vantageprobe_app'`)).rowCount)
      return false;
    await client.query('SET ROLE vantageprobe_app; RESET ROLE');
    const on = await client.query(
      `SELECT count(*)::int AS n FROM pg_class WHERE relname = 'checks' AND relrowsecurity`,
    );
    return on.rows[0].n === 1;
  } catch {
    return false;
  } finally {
    client.release();
  }
}

/** Named queries from queries.sql (the tested scheduling core). */
export const Q: Record<string, string> = (() => {
  const out: Record<string, string> = {};
  let name = '';
  for (const line of fs.readFileSync(path.join(root, 'queries.sql'), 'utf8').split('\n')) {
    const m = /^-- name: (\w+)/.exec(line);
    if (m) {
      name = m[1];
      out[name] = '';
      continue;
    }
    if (name && !line.startsWith('--')) out[name] += line + '\n';
  }
  for (const k of Object.keys(out)) out[k] = out[k].trim().replace(/;$/, '');
  return out;
})();
