/* eslint-disable @typescript-eslint/no-explicit-any */
import { overlayBands } from './charts';
import * as P from './pages';
import { windowPage } from './windowpage';
import { dashboardsPage, RANGES } from './dashpages';
import type { Input, Num } from './views';
import type { WindowAgentRow, WindowAlert, WindowCheckRow, WindowStep } from './windowpage';
import type {
  FiringAlert,
  OverviewAgent,
  OverviewCell,
  OverviewCheck,
  OverviewSummary,
} from './pages.checks';
import { isUuid } from './checkform';
import type { UiKit } from './uikit';

export function registerOverviewRoutes(k: UiKit): void {
  const { ui, db, page, U, runsOf, history, history24 } = k;
  // ---------- overview ----------
  ui.get('/', async (req, reply) => {
    const org = U(req).orgId;
    const agents = await db.query<OverviewAgent>(
      `SELECT id, name, site, enabled, (enabled AND last_seen > now() - interval '90 seconds') AS online FROM agents WHERE org_id = $1 AND NOT system ORDER BY name`,
      [org],
    );
    // up to a handful of agents the page shows a cell for each; beyond that one row per check says
    // how many locations pass, so the query stays small however many agents there are
    const wide = agents.rows.filter((a) => a.enabled).length > 8;
    const [matrix, summary, stats, firing, hist, hist24, allChecks] = await Promise.all([
      wide
        ? Promise.resolve({ rows: [] as OverviewCell[] })
        : db.query<OverviewCell>(
            `SELECT r.uid, r.check_id, c.name, c.type, r.agent_name, r.agent_site AS site, r.status, r.duration_ms, extract(epoch from now() - r.ts) AS age
                FROM run_latest r JOIN checks c ON c.id = r.check_id WHERE c.org_id = $1 ORDER BY r.check_id, r.agent_uuid`,
            [org],
          ),
      wide
        ? db.query<OverviewSummary>(
            `SELECT r.check_id, count(*)::int AS total, count(*) FILTER (WHERE r.status <> 'passed')::int AS bad,
                         (array_agg(r.agent_name ORDER BY r.agent_name) FILTER (WHERE r.status <> 'passed'))[1:3] AS bad_names
                FROM run_latest r JOIN checks c ON c.id = r.check_id WHERE c.org_id = $1 GROUP BY r.check_id`,
            [org],
          )
        : Promise.resolve({ rows: [] as OverviewSummary[] }),
      db.query<{ checks: number; success_pct: Num; failed: number }>(
        `SELECT (SELECT count(*) FROM checks WHERE enabled AND org_id = $1)::int AS checks,
                       100.0 * count(*) FILTER (WHERE status = 'passed') / NULLIF(count(*), 0) AS success_pct,
                       count(*) FILTER (WHERE status = 'failed')::int AS failed FROM runs WHERE org_id = $1 AND ts > now() - interval '24 hours' AND COALESCE(maintenance, false) = false AND COALESCE(manual, false) = false`,
        [org],
      ),
      db.query<FiringAlert>(
        `SELECT r.name AS rule, c.name AS check, (CASE WHEN a.system THEN (CASE WHEN c.type = 'heartbeat' THEN 'heartbeat' ELSE 'several locations' END) ELSE a.name END) AS agent, s.since FROM alert_state s
                JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id
                WHERE s.state = 'firing' AND c.org_id = $1 ORDER BY s.since`,
        [org],
      ),
      history(org),
      history24(org),
      db.query<OverviewCheck>(
        'SELECT id, name, type, target, enabled FROM checks WHERE org_id = $1 ORDER BY name',
        [org],
      ),
    ]);
    const sorted = matrix.rows.sort(
      (a, b) => a.name.localeCompare(b.name) || a.agent_name.localeCompare(b.agent_name),
    );
    return page(
      reply,
      P.overviewPage(U(req), {
        agents: agents.rows,
        matrix: sorted,
        summary: summary.rows,
        stats: stats.rows[0],
        firing: firing.rows,
        hist,
        hist24,
        checks: allChecks.rows,
      }),
    );
  });

  // ---------- dashboards: the fleet view ----------
  // Feeds the command palette, the alert badge and the status pill. Team-scoped like everything
  // else.
  ui.get('/ui/search', async (req, reply) => {
    const org = U(req).orgId;
    const [checks, agents, firing] = await Promise.all([
      db.query(
        `SELECT c.id, c.name, c.type, c.target, c.group_name AS "group", c.enabled, l.status FROM checks c
                LEFT JOIN LATERAL (SELECT status FROM runs r WHERE r.check_id = c.id AND NOT r.manual ORDER BY r.ts DESC LIMIT 1) l ON true WHERE c.org_id = $1 ORDER BY c.name LIMIT 500`,
        [org],
      ),
      db.query(
        `SELECT id, name, site, (enabled AND last_seen > now() - interval '90 seconds') AS online, enabled FROM agents WHERE org_id = $1 AND NOT system ORDER BY name LIMIT 200`,
        [org],
      ),
      db.query(
        `SELECT count(*)::int AS n FROM alert_state s JOIN checks c ON c.id = s.check_id WHERE s.state = 'firing' AND c.org_id = $1`,
        [org],
      ),
    ]);
    const live = agents.rows.filter((a) => a.enabled);
    return reply.header('cache-control', 'private, no-store').send({
      checks: checks.rows.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        target: String(c.target).slice(0, 120),
        group: c.group,
        status: c.status,
      })),
      agents: agents.rows.map((a) => ({ id: a.id, name: a.name, site: a.site, online: a.online })),
      firing: firing.rows[0].n,
      failing: checks.rows.filter((c) => c.enabled && c.status === 'failed').length,
      agentsOnline: live.filter((a) => a.online).length,
      agentsTotal: live.length,
      checksTotal: checks.rows.length,
    });
  });

  ui.get('/dashboards', async (req, reply) => {
    const q = req.query as Input;
    const RUNS = runsOf(req);
    const org = U(req).orgId;
    const range = RANGES[q.range as string] ? (q.range as string) : '24h';
    const hours = RANGES[range].hours;
    let check = isUuid(String(q.check ?? '')) ? String(q.check) : '';
    const availBin = Math.max(60, Math.round((hours * 3600) / 48));
    let binSecs = availBin;
    const OK = `COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false`;
    const timed = `r.status = 'passed' AND c.type <> 'traceroute'`;
    const kpi = async (lo: number, hi: number) =>
      (
        await db.query(
          `SELECT count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
        100.0 * count(*) FILTER (WHERE r.status = 'passed') / NULLIF(count(*), 0) AS avail,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE ${timed}) AS p95
      FROM ${RUNS} r JOIN checks c ON c.id = r.check_id
      WHERE ${OK} AND r.ts > now() - make_interval(hours => $1) AND r.ts <= now() - make_interval(hours => $2)`,
          [lo, hi],
        )
      ).rows[0];
    const [
      prev,
      perCheckAndTotal,
      sparkRows,
      buckets,
      heat,
      steps,
      origins,
      errors,
      maint,
      checks,
    ] = await Promise.all([
      kpi(hours * 2, hours),
      db.query(
        // grouped by check id alone, with each check's threshold read once rather than from its config on every run
        `WITH k AS MATERIALIZED (SELECT id, type <> 'traceroute' AS timed, (config->>'degraded_ms')::int AS degraded_ms FROM checks WHERE org_id = '${org}'::uuid)
        SELECT c.id, c.name, c.type, a.runs, a.failed, a.avail, a.p50, a.p95, a.degraded, a.flaky FROM (
          SELECT r.check_id, count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
            100.0 * count(*) FILTER (WHERE r.status = 'passed') / NULLIF(count(*), 0) AS avail,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND k.timed) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND k.timed) AS p95,
            count(*) FILTER (WHERE r.status = 'passed' AND r.duration_ms > k.degraded_ms)::int AS degraded,
            count(*) FILTER (WHERE r.status = 'passed' AND r.retry > 0)::int AS flaky
          FROM ${RUNS} r JOIN k ON k.id = r.check_id WHERE ${OK} AND r.ts > now() - make_interval(hours => $1)
          GROUP BY GROUPING SETS ((r.check_id), ())) a
        LEFT JOIN checks c ON c.id = a.check_id ORDER BY a.avail ASC NULLS LAST, c.name`,
        [hours],
      ),
      db.query(
        `SELECT r.check_id, date_bin(make_interval(secs => $2), r.ts, timestamptz '2000-01-01') AS t,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) AS v
        FROM ${RUNS} r JOIN checks c ON c.id = r.check_id WHERE ${OK} AND ${timed} AND r.ts > now() - make_interval(hours => $1) GROUP BY 1, 2 ORDER BY 2`,
        [hours, availBin],
      ),
      db.query(
        `SELECT date_bin(make_interval(secs => $2), r.ts, timestamptz '2000-01-01') AS t, count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed
        FROM ${RUNS} r WHERE ${OK} AND r.ts > now() - make_interval(hours => $1) GROUP BY 1 ORDER BY 1`,
        [hours, availBin],
      ),
      db.query(
        `SELECT h.check_id, c.name, h.site, h.runs, h.avail FROM (
          SELECT r.check_id, r.agent_site AS site, count(*)::int AS runs, 100.0 * count(*) FILTER (WHERE r.status = 'passed') / count(*) AS avail
          FROM ${RUNS} r WHERE ${OK} AND r.ts > now() - make_interval(hours => $1) GROUP BY 1, 2) h
        JOIN checks c ON c.id = h.check_id ORDER BY h.avail LIMIT 6000`,
        [hours],
      ),
      db.query(
        // medians, so one slow run does not make a step look slower; at least 10 passed runs on each side, so a handful of runs does not either
        `SELECT c.id AS check_id, c.name AS check, c.type AS suite, s.step,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY s.ms) FILTER (WHERE r.ts > now() - make_interval(hours => $1)) AS now_ms,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY s.ms) FILTER (WHERE r.ts <= now() - make_interval(hours => $1)) AS prev_ms,
          count(*) FILTER (WHERE r.ts > now() - make_interval(hours => $1))::int AS now_n,
          count(*) FILTER (WHERE r.ts <= now() - make_interval(hours => $1))::int AS prev_n
        FROM run_steps s JOIN runs r ON r.uid = s.run_uid JOIN checks c ON c.id = r.check_id AND c.org_id = '${org}'::uuid
        WHERE r.status = 'passed' AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false) AND upper(s.step) <> 'TOTAL' AND r.ts > now() - make_interval(hours => $1 * 2)
        GROUP BY 1, 2, 3, 4
        HAVING count(*) FILTER (WHERE r.ts > now() - make_interval(hours => $1)) >= 10 AND count(*) FILTER (WHERE r.ts <= now() - make_interval(hours => $1)) >= 10`,
        [hours],
      ),
      db.query(
        `SELECT h.asn, h.org, count(*)::int AS runs, avg(h.loss_pct) AS avg_loss, string_agg(DISTINCT r.agent_site, ', ') AS sites
        FROM ${RUNS} r JOIN hops h ON h.run_uid = r.uid AND h.hop = r.problem_hop
        WHERE r.ts > now() - make_interval(hours => $1) GROUP BY 1, 2 ORDER BY runs DESC LIMIT 6`,
        [hours],
      ),
      db.query(
        `SELECT left(r.error, 160) AS error, count(*)::int AS n, string_agg(DISTINCT c.name, ', ') AS checks
        FROM ${RUNS} r JOIN checks c ON c.id = r.check_id WHERE r.status = 'failed' AND r.error IS NOT NULL AND ${OK} AND r.ts > now() - make_interval(hours => $1)
        GROUP BY 1 ORDER BY n DESC LIMIT 6`,
        [hours],
      ),
      db.query(
        `SELECT count(*)::int AS n FROM ${RUNS} x WHERE maintenance AND ts > now() - make_interval(hours => $1)`,
        [hours],
      ),
      db.query('SELECT id, name, type FROM checks WHERE org_id = $1 ORDER BY name', [org]),
    ]);
    // the same scan gives each check and, as the row with no check, the headline numbers for the range
    const perCheck = { rows: perCheckAndTotal.rows.filter((r) => r.id !== null) };
    const cur = perCheckAndTotal.rows.find((r) => r.id === null) ?? {
      runs: 0,
      failed: 0,
      avail: null,
      p95: null,
    };
    if (check && !checks.rows.some((c) => c.id === check)) check = '';
    // Mixing a 400 ms API with a 15 s checkout in one percentile line says nothing, so default to
    // the slowest timed check.
    if (!check)
      check =
        perCheck.rows
          .filter((c) => c.type !== 'traceroute' && c.p95 !== null)
          .sort((a, b) => Number(b.p95) - Number(a.p95))[0]?.id ?? '';
    // One point per run of the check when that fits (a 5 minute check gets 5 minute points);
    // coarser only when there would be too many.
    if (check) {
      const iv = Number(
        (await db.query('SELECT interval_seconds FROM checks WHERE id = $1', [check])).rows[0]
          ?.interval_seconds ?? 0,
      );
      if (iv > 0) binSecs = iv * Math.max(1, Math.ceil((hours * 3600) / iv / 300));
    }
    // the trend line, read once: for the chosen check, or for the whole fleet when nothing is timed
    const trendBuckets = check
      ? await db.query(
          `SELECT date_bin(make_interval(secs => $2), r.ts, timestamptz '2000-01-01') AS t, count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed') AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed') AS p95
        FROM ${RUNS} r WHERE COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false AND r.ts > now() - make_interval(hours => $1) AND r.check_id = $3 GROUP BY 1 ORDER BY 1`,
          [hours, binSecs, check],
        )
      : await db.query(
          `SELECT date_bin(make_interval(secs => $2), r.ts, timestamptz '2000-01-01') AS t, count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE ${timed}) AS p50,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE ${timed}) AS p95
        FROM ${RUNS} r JOIN checks c ON c.id = r.check_id WHERE ${OK} AND r.ts > now() - make_interval(hours => $1) AND c.type <> 'traceroute'
        GROUP BY 1 ORDER BY 1`,
          [hours, binSecs],
        );
    const sparks: Record<string, number[]> = {};
    for (const r of sparkRows.rows) {
      sparks[r.check_id] ??= [];
      sparks[r.check_id].push(Number(r.v));
    }
    return page(
      reply,
      dashboardsPage(U(req), {
        range,
        check,
        checks: checks.rows,
        kpi: { ...cur, prev_avail: prev.avail, prev_p95: prev.p95 },
        perCheck: perCheck.rows.map((c) => ({ ...c, spark: sparks[c.id] ?? [] })),
        buckets: buckets.rows,
        trendBuckets: trendBuckets.rows,
        heat: heat.rows,
        steps: steps.rows,
        origins: origins.rows,
        errors: errors.rows,
        maintExcluded: maint.rows[0].n,
        binSecs,
        availBinSecs: availBin,
        bands: await overlayBands(
          db,
          org,
          check || null,
          new Date(Date.now() - hours * 3600_000),
          new Date(),
        ),
      }),
    );
  });

  // ---------- window: everything that happened to the checks in one time slice ----------
  ui.get('/window', async (req, reply) => {
    const q = req.query as Input;
    const RUNS = runsOf(req);
    const org = U(req).orgId;
    const from = new Date(String(q.from ?? '')),
      to = new Date(String(q.to ?? ''));
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from)
      return reply.code(400).send('Give a valid from and to time, with to after from.');
    if (to.getTime() - from.getTime() > 31 * 86400_000)
      return reply.code(400).send('A window can cover at most 31 days.');
    const cid = isUuid(String(q.check ?? '')) ? String(q.check) : '';
    const check = cid
      ? ((
          await db.query(
            'SELECT id, name, slug, type, interval_seconds FROM checks WHERE id = $1 AND org_id = $2',
            [cid, org],
          )
        ).rows[0] ?? null)
      : null;
    const sel = check ? 'AND r.check_id = $3' : '';
    const p: unknown[] = check ? [from, to, check.id] : [from, to];
    const [kpi, runs, perCheck, perAgent, steps, alerts, maint, origins, errors] =
      await Promise.all([
        db.query(
          `SELECT count(*) FILTER (WHERE COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false)::int AS runs, count(*) FILTER (WHERE r.status = 'failed' AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false)::int AS failed,
          100.0 * count(*) FILTER (WHERE r.status = 'passed' AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false) / NULLIF(count(*) FILTER (WHERE COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false), 0) AS avail,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND c.type <> 'traceroute') AS p50,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND c.type <> 'traceroute') AS p95,
          count(*) FILTER (WHERE r.maintenance)::int AS maint
        FROM ${RUNS} r LEFT JOIN checks c ON c.id = r.check_id WHERE r.ts >= $1 AND r.ts < $2 ${sel}`,
          p,
        ),
        db.query(
          `SELECT r.uid, r.ts, r.check_id, r.test_id, c.name AS check_name, r.agent_id, r.agent_site, r.status, r.duration_ms, r.error, r.dest_loss_pct, r.retry, r.maintenance
        FROM ${RUNS} r LEFT JOIN checks c ON c.id = r.check_id WHERE r.ts >= $1 AND r.ts < $2 ${sel} ORDER BY r.ts DESC LIMIT 501`,
          p,
        ),
        check
          ? Promise.resolve({ rows: [] as WindowCheckRow[] })
          : db.query<WindowCheckRow>(
              `SELECT c.id AS check_id, c.name, c.type, count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND c.type <> 'traceroute') AS p50, max(r.duration_ms) FILTER (WHERE c.type <> 'traceroute') AS max
        FROM ${RUNS} r JOIN checks c ON c.id = r.check_id WHERE r.ts >= $1 AND r.ts < $2 AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false GROUP BY 1, 2, 3 ORDER BY failed DESC, c.name`,
              p,
            ),
        check
          ? db.query<WindowAgentRow>(
              `SELECT r.agent_id, r.agent_site, count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed') AS p50, max(r.duration_ms) AS max
        FROM ${RUNS} r WHERE r.ts >= $1 AND r.ts < $2 AND r.check_id = $3 AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false GROUP BY 1, 2 ORDER BY 1`,
              p,
            )
          : Promise.resolve({ rows: [] as WindowAgentRow[] }),
        check
          ? db.query<WindowStep>(
              `SELECT s.step, avg(s.ms) FILTER (WHERE r.ts >= $1) AS now_ms, avg(s.ms) FILTER (WHERE r.ts < $1) AS base_ms
        FROM run_steps s JOIN runs r ON r.uid = s.run_uid
        WHERE r.check_id = $3 AND r.status = 'passed' AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false AND upper(s.step) <> 'TOTAL' AND r.ts >= $1 - interval '24 hours' AND r.ts < $2
        GROUP BY 1 HAVING count(*) FILTER (WHERE r.ts >= $1) > 0 ORDER BY 1`,
              p,
            )
          : Promise.resolve({ rows: [] as WindowStep[] }),
        db.query<WindowAlert>(
          `SELECT ts, rule_name, check_slug, agent_name, state, message FROM alert_events WHERE org_id = '${org}'::uuid AND ts >= $1 AND ts < $2 ${check ? 'AND check_slug = $3' : ''} ORDER BY ts`,
          check ? [from, to, check.slug] : [from, to],
        ),
        db.query(
          `SELECT name FROM maintenance_windows w WHERE w.org_id = '${org}'::uuid AND w.starts_at < $2 AND w.ends_at > $1 ${check ? 'AND (w.check_id IS NULL OR w.check_id = $3)' : ''}`,
          p,
        ),
        db.query(
          `SELECT h.asn, h.org, count(*)::int AS runs, avg(h.loss_pct) AS avg_loss, string_agg(DISTINCT r.agent_site, ', ') AS sites
        FROM ${RUNS} r JOIN hops h ON h.run_uid = r.uid AND h.hop = r.problem_hop WHERE r.ts >= $1 AND r.ts < $2 ${sel} GROUP BY 1, 2 ORDER BY runs DESC LIMIT 5`,
          p,
        ),
        db.query(
          `SELECT left(r.error, 160) AS error, count(*)::int AS n, string_agg(DISTINCT c.name, ', ') AS checks
        FROM ${RUNS} r JOIN checks c ON c.id = r.check_id WHERE r.status = 'failed' AND r.error IS NOT NULL AND COALESCE(r.maintenance, false) = false AND COALESCE(r.manual, false) = false AND r.ts >= $1 AND r.ts < $2 ${sel} GROUP BY 1 ORDER BY n DESC LIMIT 6`,
          p,
        ),
      ]);
    return page(
      reply,
      windowPage(U(req), {
        from,
        to,
        check,
        kpi: kpi.rows[0],
        runs: runs.rows.slice(0, 500),
        truncated: runs.rows.length > 500,
        perCheck: perCheck.rows,
        perAgent: perAgent.rows,
        steps: steps.rows,
        alerts: alerts.rows,
        maint: maint.rows,
        origins: origins.rows,
        errors: errors.rows,
      }),
    );
  });
}
