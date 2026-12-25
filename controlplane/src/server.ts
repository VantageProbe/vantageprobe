import { rotateSecrets } from './secrets';
import { settled } from './background';
import { startLeader } from './leader';
import { startAuditStream } from './audit';
import { objectClient } from './evidence';
import { loadConfig, productionNotes, validateConfig, type Config } from './config';
import { connect, detectRls, migrate, provisionRuntimeRole, type Db } from './db';
import { buildApp } from './app';
import { makeMailer } from './mailer';
import { startLoops } from './scheduler';
import { Listener } from './listener';
import { JobWake } from './wake';
import { ChangeHub } from './changehub';
import { otlpFromEnv } from './otlp';
import { runtime } from './status';
import { sha256 } from './auth';
import { asSystem } from './db';
import { BUILTIN } from './permissions';
import { systemDns } from './ipinfo';
import { ensureInitialAdmin, firstRunNotice } from './firstrun';
import { loadServerSettings } from './serversettings';
import { isFreshInstall, setUpSelfMonitoring, loadSelfRum, isLoopback } from './selfmonitor';
import { resolveSecretsKey } from './kms';
import { ensureBootstrapToken, ensureSecretsKey } from './keyfile';
import { configureOutbound } from './destinations';

export type BootstrapAction = 'created' | 'unchanged' | 'token-updated' | 'renamed';

/**
 * Makes the agent described by BOOTSTRAP_AGENT_TOKEN / _NAME / _SITE exist, whatever the database
 * already holds, so starting again
 * (or starting against a restored backup) never fails and never makes a second agent. The token is
 * the agent's identity, the name
 * its label:
 *  - a row already has this token: it is kept as it is (its name, site and enabled flag may have
 * been edited since). A placeholder
 *    name (`agent-xxxxxx`, still waiting for the server's name) becomes the configured name when
 * that name is free; a name that
 *    belongs to another agent is left alone and reported as a warning;
 *  - no row has the token but one has the name: the token is replaced (how the token is rotated);
 *  - neither: the agent is created. Without a name it gets a placeholder until it reports in.
 * Runs in one transaction under an advisory lock, so replicas starting together do not race.
 */
export async function reconcileBootstrapAgent(
  db: Db,
  token: string,
  name: string,
  site: string,
): Promise<{ action: BootstrapAction; warning?: string }> {
  const hash = sha256(token);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(727277)');
    const byToken = (
      await client.query('SELECT id, name, name_auto FROM agents WHERE token_hash = $1', [hash])
    ).rows[0];
    const byName = name
      ? (await client.query('SELECT id FROM agents WHERE name = $1', [name])).rows[0]
      : undefined;
    let out: { action: BootstrapAction; warning?: string };
    if (byToken) {
      out = { action: 'unchanged' };
      if (name && byToken.name !== name) {
        if (byName)
          out = {
            action: 'unchanged',
            warning: `the name "${name}" belongs to another agent, so the agent with this token stays named "${byToken.name}"`,
          };
        else if (byToken.name_auto) {
          await client.query('UPDATE agents SET name = $2, name_auto = false WHERE id = $1', [
            byToken.id,
            name,
          ]);
          out = { action: 'renamed' };
        }
      }
    } else if (byName) {
      await client.query('UPDATE agents SET token_hash = $2 WHERE id = $1', [byName.id, hash]);
      out = { action: 'token-updated' };
    } else if (name) {
      await client.query('INSERT INTO agents (name, site, token_hash) VALUES ($1,$2,$3)', [
        name,
        site,
        hash,
      ]);
      out = { action: 'created' };
    } else {
      // No name given: a placeholder until the agent reports its server's name (see the heartbeat).
      await client.query(
        'INSERT INTO agents (name, site, token_hash, name_auto) VALUES ($1,$2,$3,true) ON CONFLICT DO NOTHING',
        [`agent-${hash.slice(0, 6)}`, site, hash],
      );
      out = { action: 'created' };
    }
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** First-start conveniences for the all-in-one compose file. */
export async function bootstrap(db: Db, cfg: Config): Promise<void> {
  // The built-in roles follow the permission catalog (a release that adds a "See" permission puts
  // it in Viewer for every team).
  await asSystem(() =>
    db.query(
      `UPDATE roles SET permissions = $1, name = $2, description = $3 WHERE builtin AND slug = 'viewer'`,
      [BUILTIN.viewer.perms, BUILTIN.viewer.name, BUILTIN.viewer.description],
    ),
  );
  await loadServerSettings(db, cfg);
  if (cfg.production && cfg.publicUrl.startsWith('http://') && !isLoopback(cfg.publicUrl))
    throw new Error(
      `VANTAGEPROBE_ENV=production: PUBLIC_URL is ${cfg.publicUrl}, so passwords and agent tokens would cross the network in clear text. Use an https:// address behind a TLS proxy (docs/security.md)`,
    );
  for (const n of productionNotes(cfg)) console.warn(`VANTAGEPROBE_ENV=production: ${n}`);
  // decided before the first administrator is made: a database with a user in it is not new
  const fresh = cfg.selfMonitor && cfg.publicUrl && (await isFreshInstall(db));
  const first = await ensureInitialAdmin(db, cfg);
  if (first) console.log('\n' + firstRunNotice(first) + '\n');
  if (cfg.publicUrl.startsWith('http://') && !isLoopback(cfg.publicUrl))
    console.warn(
      `PUBLIC_URL is ${cfg.publicUrl}: passwords and agent tokens cross the network in clear text. Put a TLS proxy in front (docs/security.md) and use an https:// address.`,
    );
  if (cfg.bootstrapAgentToken) {
    const r = await reconcileBootstrapAgent(
      db,
      cfg.bootstrapAgentToken,
      cfg.bootstrapAgentName,
      cfg.bootstrapAgentSite,
    );
    if (r.warning) console.warn(`bootstrap agent: ${r.warning}`);
  }
  if (fresh && !isLoopback(cfg.publicUrl)) {
    try {
      const r = await setUpSelfMonitoring(db, cfg.publicUrl);
      if (r.created.length)
        console.log(
          `self-monitoring: set up (${r.created.join(', ')}). SELF_MONITOR=false turns this off.`,
        );
    } catch (e) {
      console.warn(`self-monitoring: not set up (${(e as Error).message})`);
    }
  }
  await loadSelfRum(db);
  if (cfg.seedDefaultCheck) {
    const n = await db.query('SELECT count(*)::int AS n FROM checks');
    if (n.rows[0].n === 0) {
      await db.query(
        `INSERT INTO checks (slug, name, type, target, config, interval_seconds, timeout_seconds)
         VALUES ('todo-flow', 'Todo list flow', 'browser', 'https://demo.playwright.dev', $1, 300, 150)`,
        [JSON.stringify({ spec: 'todo-flow.spec.ts' })],
      );
    }
  }
}

async function main() {
  const cfg = loadConfig();
  configureOutbound({ blockPrivate: cfg.webhookBlockPrivate });
  validateConfig(cfg);
  // With DATABASE_ADMIN_URL the schema owner runs the migrations on its own short-lived connection, and everything else uses
  // DATABASE_URL, which can then be a role that owns nothing (docs/operations.md, "Running as a least-privileged role").
  const admin = cfg.databaseAdminUrl ? connect(cfg.databaseAdminUrl, 2) : null;
  const db = connect(cfg.databaseUrl, cfg.dbPoolMax, cfg.dbStatementTimeoutMs);
  // The bundled stack: the runtime login role does not exist the first time, so DATABASE_URL cannot connect until it is made. Make it first,
  // over the owner connection (the migrations below create the group roles it is granted, so they run first).
  let provisioned = false;
  for (let i = 0; ; i++) {
    try {
      const applied = await migrate(admin ?? db);
      if (applied.length) console.log('applied migrations:', applied.join(', '));
      if (admin && cfg.provisionRuntimeRole && !provisioned) {
        console.log(
          `database: runtime role ${await provisionRuntimeRole(admin, cfg.databaseUrl)} is ready (it owns nothing; the owner connection is used only for migrations)`,
        );
        provisioned = true;
      }
      break;
    } catch (e) {
      if ((e as { code?: string }).code === '28P01')
        throw new Error(
          `the database refused the password (28P01). The Postgres volume keeps the password it was first created with, so changing POSTGRES_PASSWORD in .env later does not change it. Either put the original password back, or set the new one inside Postgres: ./deploy/set-db-password.sh   (a password with @ : / # or % must be URL-encoded in DATABASE_URL)`,
        );
      if (i >= 30) throw e;
      console.log(`waiting for database: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (admin) {
    await admin.end();
    try {
      await db.query('SELECT 1 FROM roles LIMIT 1');
    } catch (e) {
      if ((e as { code?: string }).code === '42501')
        throw new Error(
          'DATABASE_URL\'s role cannot read the schema yet. The migrations have run; now grant it the runtime roles as the owner: GRANT vantageprobe_system TO <role>; GRANT vantageprobe_app TO <role> WITH INHERIT FALSE, SET TRUE; (docs/operations.md, "Running as a least-privileged role"), then start again.',
        );
      throw e;
    }
    await detectRls(db);
    if (!db.rls)
      console.warn(
        'row-level security is not active for DATABASE_URL: the role cannot switch to vantageprobe_app (grant it with: GRANT vantageprobe_app TO <role> WITH INHERIT FALSE, SET TRUE)',
      );
  }
  const tok = ensureBootstrapToken(cfg);
  if (tok.message) console.log(`bootstrap agent: ${tok.message}`);
  if ((await resolveSecretsKey(cfg)).used)
    console.log('secrets: master key unwrapped by the key service');
  const key = await ensureSecretsKey(db, cfg);
  if (key.message)
    (key.source === 'generated' || key.source === 'file' ? console.log : console.warn)(
      `secrets: ${key.message}`,
    );
  await bootstrap(db, cfg);
  // Every start: secrets under an old key, or saved before they were bound to their team, are re-encrypted. This used to run only when
  // SECRETS_KEY_PREVIOUS was set, so the old form was never cleaned up on an ordinary install.
  {
    const r = await rotateSecrets(db, cfg);
    if (r.rotated || r.unreadable)
      console.log(
        `secret key rotation: ${r.rotated} re-encrypted under the current key and team${r.unreadable ? `, ${r.unreadable} unreadable (add the key that encrypted them to SECRETS_KEY_PREVIOUS)` : ''}`,
      );
  }
  if (cfg.rlsRequired && !db.rls)
    throw new Error(
      'RLS_REQUIRED is set but row-level security is not active: the vantageprobe_app database role is missing or unusable (a restore into a new Postgres loses it; deploy/restore.sh recreates it, or run: CREATE ROLE vantageprobe_app NOLOGIN and restart so the migrations can grant it). Team isolation would rest on query filters alone.',
    );
  const objects = objectClient(cfg);
  if (objects) {
    // A store that is still starting (a fresh compose stack) is waited for, like the database; a
    // wrong key or bucket is not retried.
    const until = Date.now() + 90_000;
    for (;;) {
      try {
        try {
          await objects.check();
        } catch (e) {
          if ((e as { status?: number }).status === 404) {
            await objects.ensureBucket();
            console.log(`created bucket ${cfg.s3Bucket}`);
            await objects.check();
          } else throw e;
        }
        console.log(
          `evidence store: ${cfg.s3Endpoint} bucket ${cfg.s3Bucket} (write, read and delete checked)`,
        );
        break;
      } catch (e) {
        const unreachable =
          /unreachable|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i.test(
            (e as Error).message,
          );
        if (unreachable && Date.now() < until) {
          console.log(
            `waiting for the evidence store at ${cfg.s3Endpoint}: ${(e as Error).message}`,
          );
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw new Error(
          `cannot use the evidence store at ${cfg.s3Endpoint}: ${(e as Error).message}`,
        );
      }
    }
  }
  const otlp = otlpFromEnv();
  if (otlp) {
    otlp.start();
    console.log('exporting results to the OpenTelemetry collector');
  }
  const line = new Listener(cfg.databaseUrl, {
    log: (m) => console.log(m),
    send: (channel, payload) =>
      asSystem(() => db.query('SELECT pg_notify($1, $2)', [channel, payload])),
  });
  const wake = new JobWake(line);
  const changes = new ChangeHub(line);
  line.start();
  const deps = { db, cfg, dns: systemDns, mail: makeMailer(cfg), otlp, wake, changes };
  const app = buildApp(deps, { level: process.env.LOG_LEVEL ?? 'info' });
  const leader = startLeader(db, {
    onChange: (l) =>
      console.log(
        l
          ? 'this replica is now the leader: running the scheduler and retention'
          : 'this replica is not the leader',
      ),
  });
  runtime.leader = () => leader.isLeader();
  runtime.listening = () => line.live;
  const stopLoops = startLoops(db, cfg, leader, deps);
  const stopStream = startAuditStream(db, cfg, () => leader.isLeader());
  if (cfg.auditStreamUrl) console.log('streaming audit events to the receiver in AUDIT_STREAM_URL');
  const stop = () => {
    stopLoops();
    stopStream();
    line.stop();
    void leader.stop();
  };
  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    stop();
    const finish = async () => {
      await app.close();
      await settled();
      await otlp?.stop();
      await db.end();
    };
    // What is being answered and the alert notices on their way out get a moment, less than Docker gives before it kills (10 s). A result
    // that does not make it is sent again by its agent, a notice by the next server.
    await Promise.race([
      finish().catch((e: Error) => console.error('while stopping:', e.message)),
      new Promise((r) => setTimeout(r, 8000)),
    ]);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
