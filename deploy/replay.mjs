#!/usr/bin/env node
// Replays detectors over a check's real history and reports what each would have alerted on, so a detector is judged on your own data before
// it is switched on. Reads the runs table only.
//
//   node deploy/replay.mjs --db postgresql://... [--check <slug>] [--days 30] [--agent <name>]
//
// Needs `npm run build` in controlplane/ first. With no --check it takes the 10 checks with the most runs.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const cp = path.join(here, '..', 'controlplane');
const require = createRequire(path.join(cp, 'package.json'));
const { Pool } = require('pg');
const { cusum, madBaseline, fixedThreshold, replay } = require(path.join(cp, 'dist/src/replay.js'));

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const db = arg('db', process.env.DATABASE_URL);
if (!db) {
  console.error('usage: node deploy/replay.mjs --db <postgres url> [--check <slug>] [--days 30] [--agent <name>]');
  process.exit(2);
}
const days = Number(arg('days', 30));
const pool = new Pool({ connectionString: db });
const checks = arg('check')
  ? (await pool.query('SELECT id, slug FROM checks WHERE slug = $1', [arg('check')])).rows
  : (
      await pool.query(
        `SELECT c.id, c.slug FROM checks c JOIN runs r ON r.check_id = c.id AND r.ts > now() - make_interval(days => $1)
          GROUP BY c.id, c.slug ORDER BY count(*) DESC LIMIT 10`,
        [days],
      )
    ).rows;

const fmt = (s) => `${s.alerts} alert${s.alerts === 1 ? '' : 's'}`;
for (const c of checks) {
  const agents = (
    await pool.query(
      `SELECT a.id, a.name FROM agents a WHERE EXISTS (SELECT 1 FROM runs r WHERE r.check_id = $1 AND r.agent_uuid = a.id AND r.ts > now() - make_interval(days => $2)) ${arg('agent') ? 'AND a.name = $3' : ''} LIMIT 5`,
      arg('agent') ? [c.id, days, arg('agent')] : [c.id, days],
    )
  ).rows;
  for (const a of agents) {
    const rows = (
      await pool.query(
        `SELECT extract(epoch FROM ts)::float8 AS t, duration_ms, status FROM runs
          WHERE check_id = $1 AND agent_uuid = $2 AND ts > now() - make_interval(days => $3) AND NOT maintenance AND NOT manual ORDER BY ts`,
        [c.id, a.id, days],
      )
    ).rows;
    if (rows.length < 200) continue;
    const series = rows.map((r) => ({ t: r.t, ms: r.status === 'passed' ? r.duration_ms : null, ok: r.status === 'passed' }));
    // the stretches that were really bad: runs failed in a row for 3 or more
    const incidents = [];
    for (let i = 0, start = -1; i <= series.length; i++) {
      const bad = i < series.length && !series[i].ok;
      if (bad && start < 0) start = i;
      if (!bad && start >= 0) {
        if (i - start >= 3) incidents.push({ from: series[start].t, to: series[i - 1].t });
        start = -1;
      }
    }
    const med = [...series.filter((p) => p.ms).map((p) => p.ms)].sort((x, y) => x - y)[Math.floor(series.length / 2)] ?? 0;
    console.log(`\n${c.slug} on ${a.name}: ${rows.length} runs over ${days} days, median ${med} ms, ${incidents.length} outage(s) of 3+ failed runs`);
    for (const [name, det] of [
      ['changepoint (CUSUM)', cusum()],
      ['usual range (median + 4 deviations, 3 in a row)', madBaseline({ consecutive: 3 })],
      [`fixed limit at 3x median (${med * 3} ms, 3 in a row)`, fixedThreshold(med * 3, 3)],
    ]) {
      const s = replay(series, det, []);
      console.log(`  ${name.padEnd(52)} ${fmt(s)}${s.alerts ? ` (${(s.alerts / days).toFixed(2)} a day)` : ''}`);
    }
  }
}
await pool.end();
