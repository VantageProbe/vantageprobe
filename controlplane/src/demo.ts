/* eslint-disable @typescript-eslint/no-explicit-any */
// Loads three days of believable DEMO data so the UI can be explored before real agents report.
//   DATABASE_URL=... ARTIFACT_DIR=... node dist/src/demo.js        (set DEMO_FORCE=true to add to a
// database that already has checks; --remove takes it all out again). Admins can do both from the Checks page.
// Everything it creates is labelled: agent hostnames start with "demo-" and check names end with
// "(demo)".
import path from 'node:path';
import { connect, migrate, type Db } from './db';
import { seedAlerts } from './demo/alerts';
import { seedEstate } from './demo/estate';
import { seedEndpoints } from './demo/endpoints';
import { attachEvidence, buildHistory, storeHistory } from './demo/history';
import { readWidgets } from './boards';
import { seedMesh } from './demo/mesh';
import { removeRealUsers, seedRealUsers } from './demo/realusers';
import { seedStories } from './demo/story';
import { removeDemoSpec, seedDemoSpec } from './demo/spec';
import { seedSecondTeam } from './demo/team';

/** Loads the demo data: a team with agents and checks and three days of runs, alerts, a second team, devices and a mesh. */
export async function seedDemo(
  db: Db,
  artifactDir: string,
  assetsDir = path.resolve(__dirname, '../../demo-assets/failure-run'),
  testsDir?: string,
): Promise<{ runs: number }> {
  const now = Date.now();
  const { agentIds, checkIds } = await seedEstate(db);
  const history = buildHistory(agentIds, checkIds, now);
  await storeHistory(db, history, checkIds);
  await attachEvidence(db, history.failedBrowser, artifactDir, assetsDir);
  await seedAlerts(db, agentIds, checkIds, now);
  await seedSecondTeam(db, now);
  await seedEndpoints(db);
  await seedRealUsers(db);
  await seedBoard(db);
  await seedMesh(db);
  await seedStories(db, checkIds, now);
  // the browser check's test, so the check links to it; a tests folder that cannot be written
  // leaves the check saying its test is missing, which is all that is lost
  if (testsDir) await seedDemoSpec(testsDir).catch(() => false);
  return { runs: history.runRows.length };
}

export const DEMO_BOARD = 'Service overview (demo)';

/** A dashboard over the demo data: one of each kind of widget, so the Dashboards page has something to open. */
async function seedBoard(db: Db): Promise<void> {
  const org = (await db.query('SELECT id FROM orgs ORDER BY created_at LIMIT 1')).rows[0]?.id;
  if (!org) return;
  const widgets = [
    { type: 'stat', title: 'Availability', metric: 'availability', w: 1 },
    { type: 'query', title: 'Failed runs', query: 'measure=failures', view: 'number', w: 1 },
    { type: 'agents', title: 'Agents', w: 1 },
    {
      type: 'query',
      title: 'Slowest sites',
      query: 'measure=duration&stat=p95&by=site',
      view: 'top',
      w: 1,
    },
    { type: 'map', title: 'Places', w: 2 },
    {
      type: 'query',
      title: 'Visitors: Largest Contentful Paint',
      query: 'measure=rum%3Alcp&stat=p75&by=device',
      view: 'chart',
      w: 2,
    },
    {
      type: 'query',
      title: 'Slowest pages for visitors',
      query: 'measure=rum%3Alcp&stat=p75&by=page',
      view: 'top',
      w: 1,
    },
    {
      type: 'query',
      title: 'Packet loss by site',
      query: 'measure=net%3Aloss&stat=avg&by=site',
      view: 'chart',
      w: 2,
    },
    { type: 'status', title: 'Checks', w: 1 },
  ];
  await db.query(
    `INSERT INTO boards (org_id, name, widgets, created_by) VALUES ($1, $2, $3, 'demo')`,
    [org, DEMO_BOARD, JSON.stringify(await readWidgets(db, org, widgets))],
  );
}

/** True when the default team has no checks of its own yet (VantageProbe watching itself does not count), so sample data can be added. */
export async function canLoadDemo(db: Db): Promise<boolean> {
  return !(
    await db.query(
      `SELECT 1 FROM checks WHERE org_id = default_org() AND slug NOT LIKE 'vantageprobe-%' LIMIT 1`,
    )
  ).rowCount;
}

/** True when sample data is loaded, so it can be offered for removal. */
export async function hasDemo(db: Db): Promise<boolean> {
  return !!(await db.query(`SELECT 1 FROM checks WHERE name LIKE '%(demo)' LIMIT 1`)).rowCount;
}

/** Hosts the demo's device tests use (example domains, so nothing real is matched). */
const DEMO_DEVICE_TARGETS = [
  'https://intranet.example.com/',
  'https://expenses.example.com/',
  'https://api.pricing.example.com/v2/health',
];

/** Removes everything seedDemo added and nothing else: the "(demo)" checks and their runs, the demo- agents and devices,
 * the demo alert channel, the device tests on example hosts, and the second team when it holds only demo data. */
export async function removeDemo(
  db: Db,
  testsDir?: string,
): Promise<{ checks: number; runs: number }> {
  if (testsDir) await removeDemoSpec(testsDir).catch(() => false);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const partner = (
      await client.query<{ id: string }>(
        `SELECT o.id FROM orgs o WHERE o.slug = 'partner-portal'
           AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.org_id = o.id AND a.hostname NOT LIKE 'demo-%')
           AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.id)`,
      )
    ).rows.map((r) => r.id);
    const checks = (
      await client.query<{ id: string; slug: string }>(
        `SELECT id, slug FROM checks WHERE name LIKE '%(demo)' OR org_id = ANY($1)`,
        [partner],
      )
    ).rows;
    const agents = (
      await client.query<{ id: string }>(
        `SELECT id FROM agents WHERE hostname LIKE 'demo-%' OR org_id = ANY($1)`,
        [partner],
      )
    ).rows.map((r) => r.id);
    const ids = checks.map((c) => c.id);
    const uids = (
      await client.query<{ uid: string }>(
        'SELECT uid FROM runs WHERE check_id = ANY($1) OR agent_uuid = ANY($2)',
        [ids, agents],
      )
    ).rows.map((r) => r.uid);
    for (const t of ['hops', 'run_steps', 'run_requests', 'page_perf', 'visual_results'])
      await client.query(`DELETE FROM ${t} WHERE run_uid = ANY($1)`, [uids]);
    await client.query('DELETE FROM runs WHERE uid = ANY($1)', [uids]);
    await client.query(
      `DELETE FROM alert_events WHERE check_slug = ANY($1) AND agent_name IN (SELECT name FROM agents WHERE id = ANY($2))`,
      [checks.map((c) => c.slug), agents],
    );
    await client.query('DELETE FROM checks WHERE id = ANY($1)', [ids]);
    await client.query('DELETE FROM agents WHERE id = ANY($1)', [agents]);
    await client.query(
      `DELETE FROM alert_channels WHERE url LIKE 'https://hooks.slack.example.com/%/demo'`,
    );
    await removeRealUsers(client);
    await client.query(`DELETE FROM boards WHERE name = $1 AND created_by = 'demo'`, [DEMO_BOARD]);
    await client.query(`DELETE FROM endpoints WHERE hostname LIKE 'demo-%'`);
    await client.query(
      'DELETE FROM endpoint_tests t WHERE target = ANY($1) AND NOT EXISTS (SELECT 1 FROM endpoint_results r WHERE r.test_id = t.id)',
      [DEMO_DEVICE_TARGETS],
    );
    await client.query('DELETE FROM orgs WHERE id = ANY($1)', [partner]);
    await client.query('COMMIT');
    return { checks: ids.length, runs: uids.length };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const db = connect(url);
  await migrate(db);
  if (process.argv.includes('--remove')) {
    const r = await removeDemo(db, process.env.TESTS_REPO_DIR ?? './tests-repo');
    console.log(`Demo data removed: ${r.checks} checks and ${r.runs} runs.`);
    await db.end();
    return;
  }
  if (!process.env.DEMO_FORCE && !(await canLoadDemo(db))) {
    console.error(
      'This database already has checks. Refusing to add demo data; set DEMO_FORCE=true to add it anyway.',
    );
    process.exit(1);
  }
  const { runs } = await seedDemo(
    db,
    process.env.ARTIFACT_DIR ?? './artifacts',
    undefined,
    process.env.TESTS_REPO_DIR ?? './tests-repo',
  );
  console.log(
    `Demo data loaded: ${runs} runs. Agent hostnames start with demo- and check names end with (demo); remove it all with: node dist/src/demo.js --remove`,
  );
  await db.end();
}
if (require.main === module)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
