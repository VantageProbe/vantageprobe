import type { Db } from './db';
import { moreMetrics } from './metricsmore';

const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const line = (name: string, labels: Record<string, string>, value: number) =>
  `${name}{${Object.entries(labels)
    .map(([k, v]) => `${k}="${esc(v)}"`)
    .join(',')}} ${Number.isFinite(value) ? value : 0}`;

export const VERSION = (process.env.VANTAGEPROBE_VERSION || '').replace(/^v/, '') || '0.3.0-dev'; // the release build sets VANTAGEPROBE_VERSION from the tag

/** Prometheus text format (0.0.4). One team when orgId is given, otherwise every team (labelled by `team`). */
export async function metricsText(db: Db, orgId: string | null): Promise<string> {
  const o = orgId;
  const [latest, avail, flaky, agents, firing, pending, checks] = await Promise.all([
    db.query(
      // run_latest holds the newest run of every check and agent, kept up to date as runs arrive: reading it is one pass
      // over what exists, where asking every agent about every check was a million lookups at a few thousand checks.
      `SELECT og.slug AS team, c.slug AS check, c.type, COALESCE(c.group_name, '') AS grp, a.name AS agent, a.site, r.status, r.duration_ms, r.ts
              FROM run_latest r JOIN checks c ON c.id = r.check_id JOIN orgs og ON og.id = c.org_id JOIN agents a ON a.id = r.agent_uuid AND a.enabled
              WHERE c.enabled AND ($1::uuid IS NULL OR c.org_id = $1) ORDER BY 1, 2, 5`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, c.slug AS check, 100.0 * count(*) FILTER (WHERE r.status = 'passed') / NULLIF(count(*), 0) AS pct
              FROM checks c JOIN orgs og ON og.id = c.org_id JOIN runs r ON r.check_id = c.id AND r.ts > now() - interval '24 hours' AND NOT r.maintenance AND NOT r.manual
              WHERE ($1::uuid IS NULL OR c.org_id = $1) GROUP BY 1, 2 ORDER BY 1, 2`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, c.slug AS check, 100.0 * count(*) FILTER (WHERE r.status = 'passed' AND r.retry > 0) / NULLIF(count(*), 0) AS pct
              FROM checks c JOIN orgs og ON og.id = c.org_id JOIN runs r ON r.check_id = c.id AND r.ts > now() - interval '7 days' AND NOT r.maintenance AND NOT r.manual
              WHERE ($1::uuid IS NULL OR c.org_id = $1) GROUP BY 1, 2 ORDER BY 1, 2`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, a.name, a.site, (a.enabled AND a.last_seen > now() - interval '90 seconds') AS up, extract(epoch FROM a.last_seen) AS seen
              FROM agents a JOIN orgs og ON og.id = a.org_id WHERE NOT a.system AND ($1::uuid IS NULL OR a.org_id = $1) ORDER BY 1, 2`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, r.name AS rule, c.slug AS check, (CASE WHEN a.system THEN (CASE WHEN c.type = 'heartbeat' THEN 'heartbeat' ELSE 'several locations' END) ELSE a.name END) AS agent FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id
              JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id JOIN orgs og ON og.id = c.org_id
              WHERE s.state = 'firing' AND ($1::uuid IS NULL OR c.org_id = $1) ORDER BY 1, 2, 3`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, count(*)::int AS n FROM jobs j JOIN checks c ON c.id = j.check_id JOIN orgs og ON og.id = c.org_id
              WHERE j.status = 'pending' AND ($1::uuid IS NULL OR c.org_id = $1) GROUP BY 1`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, c.slug AS check, c.enabled FROM checks c JOIN orgs og ON og.id = c.org_id WHERE ($1::uuid IS NULL OR c.org_id = $1) ORDER BY 1, 2`,
      [o],
    ),
  ]);
  const out: string[] = [];
  const family = (name: string, help: string, type: 'gauge' | 'counter' | 'histogram') =>
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  const lab = (r: {
    team: string;
    check: string;
    type: string;
    grp: string;
    agent: string;
    site: string;
  }) => ({
    team: r.team,
    check: r.check,
    type: r.type,
    group: r.grp,
    agent: r.agent,
    site: r.site ?? '',
  });

  family(
    'vantageprobe_check_up',
    '1 if the latest run of the check from this agent passed, 0 if it failed.',
    'gauge',
  );
  for (const r of latest.rows)
    out.push(line('vantageprobe_check_up', lab(r), r.status === 'passed' ? 1 : 0));
  family(
    'vantageprobe_check_duration_seconds',
    'Duration of the latest run of the check from this agent.',
    'gauge',
  );
  for (const r of latest.rows)
    out.push(line('vantageprobe_check_duration_seconds', lab(r), (r.duration_ms ?? 0) / 1000));
  family(
    'vantageprobe_check_last_run_timestamp_seconds',
    'When the latest run of the check from this agent happened.',
    'gauge',
  );
  for (const r of latest.rows)
    out.push(
      line(
        'vantageprobe_check_last_run_timestamp_seconds',
        lab(r),
        new Date(r.ts).getTime() / 1000,
      ),
    );
  family(
    'vantageprobe_check_availability_ratio',
    'Share of runs that passed in the last 24 hours (maintenance excluded), 0 to 1.',
    'gauge',
  );
  for (const r of avail.rows)
    out.push(
      line(
        'vantageprobe_check_availability_ratio',
        { team: r.team, check: r.check, window: '24h' },
        Number(r.pct) / 100,
      ),
    );
  family(
    'vantageprobe_check_flaky_ratio',
    'Share of runs in the last 7 days that passed only after a retry, 0 to 1.',
    'gauge',
  );
  for (const r of flaky.rows)
    out.push(
      line(
        'vantageprobe_check_flaky_ratio',
        { team: r.team, check: r.check, window: '7d' },
        Number(r.pct) / 100,
      ),
    );
  family('vantageprobe_check_enabled', '1 if the check is enabled, 0 if paused.', 'gauge');
  for (const r of checks.rows)
    out.push(
      line('vantageprobe_check_enabled', { team: r.team, check: r.check }, r.enabled ? 1 : 0),
    );
  family(
    'vantageprobe_agent_up',
    '1 if the agent has contacted the control plane in the last 90 seconds.',
    'gauge',
  );
  for (const r of agents.rows)
    out.push(
      line(
        'vantageprobe_agent_up',
        { team: r.team, agent: r.name, site: r.site ?? '' },
        r.up ? 1 : 0,
      ),
    );
  family(
    'vantageprobe_agent_last_seen_timestamp_seconds',
    'When the agent last contacted the control plane.',
    'gauge',
  );
  for (const r of agents.rows)
    if (r.seen !== null)
      out.push(
        line(
          'vantageprobe_agent_last_seen_timestamp_seconds',
          { team: r.team, agent: r.name, site: r.site ?? '' },
          Number(r.seen),
        ),
      );
  family('vantageprobe_alert_firing', '1 for every alert that is firing now.', 'gauge');
  for (const r of firing.rows)
    out.push(
      line(
        'vantageprobe_alert_firing',
        { team: r.team, rule: r.rule, check: r.check, agent: r.agent },
        1,
      ),
    );
  family('vantageprobe_jobs_pending', 'Runs waiting for an agent to pick them up.', 'gauge');
  for (const r of pending.rows) out.push(line('vantageprobe_jobs_pending', { team: r.team }, r.n));
  // Notices waiting to be delivered or given up on: a rising "dead" count means a channel is broken.
  family(
    'vantageprobe_alert_outbox',
    'Alert notices by state: pending (waiting or being retried) and dead (given up after 7 tries), from the last 14 days.',
    'gauge',
  );
  const outbox = await db.query(
    `SELECT og.slug AS team, o.status, count(*)::int AS n FROM alert_outbox o JOIN orgs og ON og.id = o.org_id
      WHERE o.status IN ('pending', 'dead') GROUP BY og.slug, o.status`,
  );
  for (const r of outbox.rows)
    out.push(line('vantageprobe_alert_outbox', { team: r.team, status: r.status }, r.n));
  // Storage, from the last hourly retention pass: alert on these to hear about a full disk or a quota early.
  const usage = await db.query(
    `SELECT og.slug AS team, u.evidence_bytes::float8 AS bytes, og.evidence_quota_gb AS quota
       FROM orgs og JOIN storage_usage u ON u.org_id = og.id AND u.day = (SELECT max(day) FROM storage_usage x WHERE x.org_id = og.id)
      WHERE ($1::uuid IS NULL OR og.id = $1) ORDER BY 1`,
    [o],
  );
  family(
    'vantageprobe_evidence_bytes',
    'Evidence (videos, traces, pictures) stored for a team.',
    'gauge',
  );
  for (const r of usage.rows)
    out.push(line('vantageprobe_evidence_bytes', { team: r.team }, r.bytes));
  family('vantageprobe_evidence_quota_bytes', "A team's evidence quota, when it has one.", 'gauge');
  for (const r of usage.rows)
    if (r.quota !== null)
      out.push(
        line('vantageprobe_evidence_quota_bytes', { team: r.team }, Number(r.quota) * 1024 ** 3),
      );
  if (o === null) {
    const site = (await db.query(`SELECT * FROM storage_site ORDER BY day DESC LIMIT 1`)).rows[0];
    if (site) {
      family('vantageprobe_storage_db_bytes', 'Size of the database.', 'gauge');
      out.push(line('vantageprobe_storage_db_bytes', {}, Number(site.db_bytes ?? 0)));
      if (site.disk_free_bytes !== null) {
        family(
          'vantageprobe_storage_disk_free_bytes',
          'Free space on the disk that holds evidence.',
          'gauge',
        );
        out.push(line('vantageprobe_storage_disk_free_bytes', {}, Number(site.disk_free_bytes)));
        family(
          'vantageprobe_storage_disk_total_bytes',
          'Size of the disk that holds evidence.',
          'gauge',
        );
        out.push(line('vantageprobe_storage_disk_total_bytes', {}, Number(site.disk_total_bytes)));
      }
      family(
        'vantageprobe_storage_missing_evidence',
        'Recent runs whose evidence the store does not hold.',
        'gauge',
      );
      out.push(line('vantageprobe_storage_missing_evidence', {}, site.missing_evidence));
    }
  }
  await moreMetrics(db, o, { family, push: (n, l, v) => out.push(line(n, l, v)) });
  family('vantageprobe_build_info', 'Control plane version.', 'gauge');
  out.push(line('vantageprobe_build_info', { version: VERSION }, 1));
  return out.join('\n') + '\n';
}
