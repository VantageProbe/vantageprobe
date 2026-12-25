#!/usr/bin/env node
// Measures the control plane's hot queries on a synthetic installation, so a sizing claim can be checked on your own hardware.
//
//   createdb vantageprobe_bench
//   cd controlplane && npx tsc -p . && cd ..
//   DATABASE_URL=postgresql://user:pw@localhost/vantageprobe_bench node deploy/scale-bench.mjs --agents 1000 --checks 3000 --runs 2000000
//
// --assert checks the fixed limits. --save FILE writes what was measured as JSON, and --compare FILE reads an earlier file (the previous
// release's) and fails when a query has become much slower than it was (deploy/benchcompare.mjs says how much is "much").
//
// It fills the database it is given with fake agents, checks and runs, so it refuses any database whose name does not contain "bench"
// or "scale". Nothing here is sent anywhere.
import { createRequire } from "node:module";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compare, table } from "./benchcompare.mjs";

const root = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "controlplane",
);
const require = createRequire(path.join(root, "package.json"));
const { connect, migrate, Q } = require(path.join(root, "dist/src/db.js"));
const text = (n) => {
  const i = process.argv.indexOf("--" + n);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const arg = (n, d) => {
  const i = process.argv.indexOf("--" + n);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const N_AG = arg("agents", 200),
  N_CK = arg("checks", 600),
  N_RUNS = arg("runs", 200000),
  PER = arg("agents-per-check", 5);
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("set DATABASE_URL to a scratch database");
  process.exit(2);
}
if (!/bench|scale/i.test(new URL(url).pathname)) {
  console.error(
    'refusing: the database name must contain "bench" or "scale" (this fills it with fake data)',
  );
  process.exit(2);
}

const db = connect(url, 4);
const ASSERT = process.argv.includes("--assert");
const measured = [];
const line = (label, mean, note = "") =>
  console.log(
    `${label.padEnd(46)} ${mean.toFixed(1).padStart(9)} ms   ${note}`,
  );
const ms = async (label, fn) => {
  const t = process.hrtime.bigint();
  const r = await fn();
  line(label, Number(process.hrtime.bigint() - t) / 1e6, r ?? "");
};

await migrate(db);
const org = (await db.query("SELECT id FROM orgs LIMIT 1")).rows[0].id;
if ((await db.query("SELECT count(*)::int AS n FROM checks")).rows[0].n === 0) {
  console.log(
    `seeding ${N_AG} agents, ${N_CK} checks (${PER} agents each, 2% on every agent), ${N_RUNS} runs ...`,
  );
  await db.query(
    `INSERT INTO agents (name, site, token_hash, last_seen, org_id) SELECT 'ag-'||g, 'site-'||(g % ${Math.max(1, Math.ceil(N_AG / 2))}), md5(g::text), now(), $1 FROM generate_series(1,${N_AG}) g`,
    [org],
  );
  await db.query(
    `INSERT INTO checks (slug, name, type, target, interval_seconds, timeout_seconds, org_id, all_agents)
    SELECT 'c-'||g, 'c'||g, (ARRAY['http','tcp','dns','http','tcp'])[1+g%5], 'https://example.com/'||g, (ARRAY[30,60,60,300,300])[1+g%5], 30, $1, false FROM generate_series(1,${N_CK}) g`,
    [org],
  );
  await db.query(
    `INSERT INTO check_agents (check_id, agent_id) SELECT c.id, a.id FROM checks c JOIN LATERAL (SELECT id FROM agents ORDER BY random() LIMIT ${PER}) a ON true`,
  );
  await db.query(
    `UPDATE checks SET all_agents = true WHERE slug IN (SELECT slug FROM checks ORDER BY random() LIMIT ${Math.max(1, Math.floor(N_CK / 50))})`,
  );
}
const { newPairsTick, dueTick } = require(
  path.join(root, "dist/src/scheduler.js"),
);
await ms("first walk of the assignments (creates the jobs)", async () => {
  await newPairsTick(db, true);
  return `${(await db.query("SELECT count(*)::int AS n FROM pair_last")).rows[0].n} pairs`;
});
if (
  (await db.query("SELECT count(*)::int AS n FROM runs")).rows[0].n === 0 &&
  N_RUNS > 0
) {
  await db.query(
    `CREATE TEMP TABLE pp AS SELECT (row_number() OVER ()) - 1 AS n, pl.check_id, pl.agent_id, a.name, a.site, a.org_id FROM pair_last pl JOIN agents a ON a.id = pl.agent_id`,
  );
  const pairs = (await db.query("SELECT count(*)::int AS n FROM pp")).rows[0].n;
  await db.query(`INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, status, org_id, duration_ms)
    SELECT 'bench-'||g, 'bench-'||g, now() - (random()*interval '30 days'), p.check_id, p.agent_id, p.name, p.site, 'x', CASE WHEN random()<0.97 THEN 'passed' ELSE 'failed' END, p.org_id, (random()*900)::int
    FROM generate_series(1,${N_RUNS}) g JOIN pp p ON p.n = g % ${pairs}`);
  await db.query("ANALYZE");
}
// Network paths, real-user visits and employees' app traffic, for the pages that join them with the runs: a fifth of the last week's runs
// crossed eight routers in one of 60 networks, a site had --rum-views visits over 14 days, and --devices laptops used one app every minute of a day.
const N_RUM = arg("rum-views", 400000),
  N_DEV = arg("devices", 150);
if (
  (await db.query("SELECT count(*)::int AS n FROM hops")).rows[0].n === 0 &&
  N_RUNS > 0
) {
  await db.query(`INSERT INTO hops (run_uid, org_id, ts, hop, ip, loss_pct, avg_ms, asn, org)
    SELECT r.uid, r.org_id, r.ts, h, '198.51.' || (h * 7 % 255) || '.' || (abs(hashtext(r.uid)) % 255), CASE WHEN random() < 0.03 THEN 20 ELSE 0 END, h * 3 + random() * 5,
           64500 + (abs(hashtext(r.uid)) + h) % 60, 'NET-' || ((abs(hashtext(r.uid)) + h) % 60)
      FROM runs r, generate_series(1, 8) h WHERE r.ts > now() - interval '7 days' AND abs(hashtext(r.uid)) % 5 = 0`);
  await db.query(
    `UPDATE runs SET problem_hop = 4 WHERE ts > now() - interval '7 days' AND abs(hashtext(uid)) % 5 = 0 AND abs(hashtext(uid)) % 31 = 0`,
  );
}
if (
  (await db.query("SELECT count(*)::int AS n FROM rum_sites")).rows[0].n === 0
) {
  const site = (
    await db.query(
      `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'bench', 'bench-key-0123456789', '{example.com}') RETURNING id`,
      [org],
    )
  ).rows[0].id;
  await db.query(
    `INSERT INTO rum_views (site_id, org_id, ts, page, device, lcp_ms, ttfb_ms, inp_ms, cls)
    SELECT $1, $2, now() - random() * interval '14 days', '/' || (g % 400), (ARRAY['desktop','mobile','tablet'])[1 + g % 3], 800 + (random() * 4000)::int, 100 + (random() * 600)::int, 50 + (random() * 400)::int, random() * 0.3
      FROM generate_series(1, ${N_RUM}) g`,
    [site, org],
  );
  await db.query(
    `INSERT INTO endpoints (org_id, hostname, token_hash) SELECT $1, 'laptop-' || g, md5('ep' || g) FROM generate_series(1, ${N_DEV}) g`,
    [org],
  );
  await db.query(
    `INSERT INTO endpoint_apps (org_id, domain, label) VALUES ($1, '*.example.com', 'bench')`,
    [org],
  );
  await db.query(
    `INSERT INTO endpoint_app_minutes (endpoint_id, org_id, domain, ts, requests, errors, total_p50, ttfb_p50)
    SELECT e.id, $1, 'example.com', date_trunc('minute', now()) - make_interval(mins => m), 5 + m % 7, (m % 50 = 0)::int, 300 + m % 400, 100
      FROM endpoints e, generate_series(1, 1440) m WHERE e.org_id = $1`,
    [org],
  );
  await db.query("ANALYZE");
}
console.log("");
// Repeats a query and reports the average and the worst of the repeats.
const reps = (label, n, fn) => async () => {
  let sum = 0,
    worst = 0;
  for (let i = 0; i < n; i++) {
    const t = process.hrtime.bigint();
    await fn();
    const d = Number(process.hrtime.bigint() - t) / 1e6;
    sum += d;
    worst = Math.max(worst, d);
  }
  line(label, sum / n, `(average of ${n}, worst ${worst.toFixed(1)} ms)`);
  measured.push({ label, mean: sum / n, worst });
};
await reps("scheduler tick, nothing due (runs every 1 s)", 5, async () => {
  await dueTick(db);
})();
await reps("expire stuck jobs (runs every 5 s)", 5, () => db.query(Q.expire))();
await reps("overview: latest result per check and agent", 5, () =>
  db.query(
    `SELECT r.uid, r.check_id, c.name, r.status FROM run_latest r JOIN checks c ON c.id = r.check_id WHERE c.org_id = $1`,
    [org],
  ),
)();
await reps("check page: latest per agent", 5, () =>
  db.query(
    `SELECT * FROM run_latest WHERE check_id = (SELECT id FROM checks LIMIT 1)`,
  ),
)();
const agent = (await db.query("SELECT id FROM agents LIMIT 1")).rows[0].id;
await reps("checks page: rates of every check (last 24 h and 7 days)", 3, () =>
  db.query(
    `WITH week AS (SELECT r.check_id, count(*) FILTER (WHERE r.ts > now() - interval '24 hours') AS n24, count(*) FILTER (WHERE r.ts > now() - interval '24 hours' AND r.status = 'passed') AS p24, count(*) FILTER (WHERE NOT r.maintenance) AS n7, count(*) FILTER (WHERE NOT r.maintenance AND r.status = 'passed' AND r.retry > 0) AS flaky FROM runs r WHERE r.ts > now() - interval '7 days' AND r.org_id = $1 GROUP BY r.check_id) SELECT c.id, 100.0 * w.p24 / NULLIF(w.n24, 0) FROM checks c LEFT JOIN week w ON w.check_id = c.id WHERE c.org_id = $1`,
    [org],
  ),
)();
const { recentRunsByCheck } = require(path.join(root, "dist/src/ui.js"));
const { networkIncidents } = require(path.join(root, "dist/src/insights.js"));
await reps("recent runs of every check (checks page strip)", 3, () =>
  recentRunsByCheck(db, org, 48),
)();
await reps("incidents, last 24 h", 3, () => networkIncidents(db, org, 24))();
await reps("agent lease (one agent)", 20, () =>
  db.query(Q.lease, [[0, 0], [agent, agent], ["check", "manual"], [1, 1], [1, 1]]),
)();
await reps("24 h success rate for the team", 3, () =>
  db.query(
    `SELECT count(*) FILTER (WHERE status = 'passed')::float / NULLIF(count(*), 0) FROM runs WHERE org_id = $1 AND ts > now() - interval '24 hours'`,
    [org],
  ),
)();
// The storage paths: the hourly pass that keeps rollups, the daily tier, a check's trend, the Prometheus scrape and the numbers on Settings → Storage.
const store = require(path.join(root, "dist/src/storage.js"));
const { metricsText } = require(path.join(root, "dist/src/metrics.js"));
await ms(
  "hourly rollups of every run (first build)",
  async () => `${await store.rollupTick(db)} rows`,
);
await reps("hourly rollup pass, nothing new (every hour)", 3, () =>
  store.rollupTick(db),
)();
await ms(
  "daily rollups of every day (first build)",
  async () => `${await store.dailyRollupTick(db)} rows`,
);
await reps("daily rollup pass, nothing new (every hour)", 3, () =>
  store.dailyRollupTick(db),
)();
// what autovacuum would have done by now on a real install: the planner sees the rollups it is about to read
await db.query("ANALYZE run_rollups, run_rollups_daily");
const ck = (
  await db.query(
    "SELECT check_id FROM run_rollups GROUP BY check_id ORDER BY count(*) DESC LIMIT 1",
  )
).rows[0]?.check_id;
if (ck)
  await reps("trend of one check, 365 days", 10, () =>
    store.trendSeries(db, ck, 365),
  )();
await reps("Prometheus scrape, every team", 3, () => metricsText(db, null))();
await reps("Settings → Storage numbers (one team)", 5, () =>
  store.storageReport(db, { artifactMaxGb: 0 }, false, org),
)();
// The pages that join the sources: Networks, Explore (and the board widgets and query API on the same engine) and the check page's
// "Beyond your agents" section.
const { listNetworks, networkDetail } = require(
  path.join(root, "dist/src/networkpage.js"),
);
const { parseQuery, runQuery } = require(
  path.join(root, "dist/src/explore.js"),
);
const { beyondAgents } = require(path.join(root, "dist/src/beyond.js"));
const kit = { db };
await reps("networks page, last 24 h", 3, () => listNetworks(kit, org, 24))();
await reps("networks page, last 7 days", 3, () =>
  listNetworks(kit, org, 168),
)();
const busyAsn = (
  await db.query(
    `SELECT asn FROM hops WHERE asn IS NOT NULL GROUP BY asn ORDER BY count(*) DESC LIMIT 1`,
  )
).rows[0]?.asn;
if (busyAsn)
  await reps("one network, last 7 days", 3, () =>
    networkDetail(kit, org, Number(busyAsn), 168),
  )();
const explore = (label, q) =>
  reps(label, 3, () => runQuery(db, org, parseQuery(q)));
await explore("explore: run time by site, 24 h", {
  measure: "duration",
  stat: "p95",
  by: "site",
  range: "24h",
})();
await explore("explore: availability by check, 7 days", {
  measure: "availability",
  by: "check",
  range: "7d",
})();
await explore("explore: failures, 30 days (rollups)", {
  measure: "failures",
  range: "30d",
})();
await explore("explore: visitors LCP by page, 7 days", {
  measure: "rum:lcp",
  stat: "p75",
  by: "page",
  range: "7d",
})();
await explore("explore: app response by device, 24 h", {
  measure: "app:response",
  stat: "avg",
  by: "device",
  range: "24h",
})();
const ckRow = (
  await db.query(
    `SELECT id, type, target FROM checks WHERE type = 'http' LIMIT 1`,
  )
).rows[0];
if (ckRow)
  await reps("beyond your agents, on a check page", 5, () =>
    beyondAgents(db, org, { ...ckRow, target: "https://example.com/1" }),
  )();
console.log("\nSizing guide: docs/scaling.md");
if (text("save")) {
  writeFileSync(
    text("save"),
    JSON.stringify(
      { agents: N_AG, checks: N_CK, runs: N_RUNS, measured },
      null,
      2,
    ) + "\n",
  );
  console.log(`saved ${measured.length} measurements to ${text("save")}`);
}
let regressed = [];
if (text("compare")) {
  const before = JSON.parse(readFileSync(text("compare"), "utf8"));
  if (
    before.agents !== N_AG ||
    before.checks !== N_CK ||
    before.runs !== N_RUNS
  )
    console.log(
      `\nnot compared: the earlier run was ${before.agents} agents, ${before.checks} checks and ${before.runs} runs, this one is ${N_AG}, ${N_CK} and ${N_RUNS}`,
    );
  else {
    const result = compare(before.measured, measured);
    console.log("\ncompared with the earlier run:\n" + table(result.rows));
    if (result.pace > 1)
      console.log(`this machine is ${result.pace.toFixed(2)}× slower than the earlier one overall, which is allowed for`);
    regressed = result.slower;
  }
}
// --assert: fail when a query that must stay cheap has become expensive. The limits are many times a healthy run's figures, so they catch a query
// that reads the whole history, not ordinary variation. The daily rollup pass sits nearest its limit (250 to 420 ms measured on a busy machine,
// 20 ms for the hourly pass); a pass that reads all history takes over 11 s, so 1000 ms still catches it.
if (ASSERT) {
  const LIMIT_MS = {
    "hourly rollup pass": 400,
    "daily rollup pass": 1000,
    "trend of one check": 100,
    "Prometheus scrape": 1500,
    "Settings → Storage": 300,
    "scheduler tick": 60,
    "expire stuck jobs": 150,
    overview: 300,
    "checks page": 400,
    "recent runs of every check": 400,
    incidents: 800,
    "check page": 80,
    "agent lease": 80,
    "24 h success rate": 800,
    "networks page": 1500,
    "one network": 800,
    "explore:": 1500,
    "beyond your agents": 150,
  };
  const failed = measured.filter((m) => {
    const k = Object.keys(LIMIT_MS).find((x) => m.label.startsWith(x));
    return k && m.mean > LIMIT_MS[k];
  });
  for (const f of failed)
    console.error(`TOO SLOW: ${f.label}: ${f.mean.toFixed(1)} ms on average`);
  if (failed.length) {
    await db.end();
    process.exit(1);
  }
  console.log("performance limits held");
}
if (regressed.length) {
  for (const r of regressed)
    console.error(
      `SLOWER THAN BEFORE: ${r.label}: ${r.before.toFixed(1)} ms → ${r.after.toFixed(1)} ms`,
    );
  await db.end();
  process.exit(1);
}
await db.end();
