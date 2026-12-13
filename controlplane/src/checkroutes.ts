import { beyondAgents } from './beyond';
import { listProxyProfiles } from './proxyprofiles';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { agentColors } from './agentcolor';
import type { AgentChoice, CheckListRow, SiteChoice } from './pages.checks';
import type { RunChoice } from './pages.runnow';
import type { FastifyRequest } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { changesForCheck } from './changes';
import { alertsOfCheck } from './alerttickets';
import { alertLimits, overlayBands } from './charts';
import {
  changeEvents,
  cloneVersion,
  duplicateCheck,
  listVersions,
  recordVersion,
  recordVersions,
  restoreVersion,
  snapshotOf,
} from './versions';
import * as P from './pages';
import { cancelRuns, enqueueNow, runOptions, runProgress } from './dispatch';
import { netOptions, netSeen } from './netmeasures';
import { checkOverview, checkSeries, checkSeriesMulti, parseMetrics } from './chartdata';
import { locationGrid, locationGridHtml } from './locationgrid';
import { registerLive } from './livepage';
import { registerTxView } from './txview';
import { ACTIVE_NOW } from './maintenance';
import type { Input } from './views';
import type {
  AgentRow,
  EnvironmentRow,
  HopRow,
  PagePerfRow,
  RunRequestRow,
  RunRow,
} from './dbtypes';
import type {
  CheckRunRow,
  CheckWithEnvironment,
  LatestRunRow,
  PathChange,
} from './pages.checkdetail';
import { networkStrip, type StepRow } from './pages.runblocks';
import { getRepo, orgTestsDir } from './testrepo';
import { secretsInTest } from './testsecrets';
import { checkUses } from './checkuses';
import { can } from './permissions';
import { loadSelfRum, setUpSelfMonitoring } from './selfmonitor';
import { asSystem } from './db';
import { canLoadDemo, removeDemo, seedDemo } from './demo';
import { cleanSettings, filmstripMode, teamBrowserSettings } from './browsersettings';
import { settingsOrigin } from './settingsorigin';
import { runExtras } from './runextras';
import { runDetails } from './pages.rundetails';
import {
  applyChoices,
  explain,
  parseSettings,
  screenshotChoice,
  settingsPanel,
  type CheckSide,
} from './specsettings';
import { agentNetwork, pathHistory, proxyHistory } from './routehistory';
import type { StepPoint } from './pages.charts';
import { arrangeSteps, normalizeHistory, normalizeSteps } from './stepphases';
import { usualSteps } from './why';
import { failureStory } from './explain';
import { parseWindow, windowStats } from './checkwindow';
import { asArray, isUuid, FormError, parseTags, listFiles, saveCheckDb } from './checkform';
import { scoreOf } from './runscore';
import type { UiKit } from './uikit';
import { param } from './input';
import { checkBoard } from './checkboard';

export function registerCheckRoutes(k: UiKit): void {
  const { ui, db, cfg, page, U, baseUrl, history, history24 } = k;
  // ---------- checks ----------
  ui.get('/checks', async (req, reply) => {
    // independent of the list query, so they run alongside it
    const side = Promise.all([
      history(U(req).orgId),
      history24(U(req).orgId),
      db.query<Pick<EnvironmentRow, 'id' | 'name'>>(
        'SELECT id, name FROM environments WHERE org_id = $1 ORDER BY position, lower(name)',
        [U(req).orgId],
      ),
    ]);
    const { rows } = await db.query<CheckListRow>(
      `
      WITH week AS (
        -- one pass over the last week for every check, where a subquery per number and check read it again and again
        SELECT r.check_id, count(*) FILTER (WHERE r.ts > now() - interval '24 hours') AS n24,
               count(*) FILTER (WHERE r.ts > now() - interval '24 hours' AND r.status = 'passed') AS p24,
               count(*) FILTER (WHERE NOT r.maintenance AND NOT r.manual) AS n7,
               count(*) FILTER (WHERE NOT r.maintenance AND NOT r.manual AND r.status = 'passed' AND r.retry > 0) AS flaky
          FROM runs r WHERE r.ts > now() - interval '7 days' AND r.org_id = $1 GROUP BY r.check_id)
      SELECT c.*, (SELECT e.name FROM environments e WHERE e.id = c.environment_id) AS environment_name, (SELECT count(*) FROM check_agents ca WHERE ca.check_id = c.id)::int AS agent_count,
             100.0 * s.p24 / NULLIF(s.n24, 0) AS success_pct, COALESCE(s.flaky, 0)::int AS flaky_runs, COALESCE(s.n7, 0)::int AS runs_7d,
             l.status AS last_status, extract(epoch from now() - l.ts) AS last_age, COALESCE(l.fallbacks, 0) AS fallbacks,
             EXISTS (SELECT 1 FROM maintenance_windows w WHERE w.org_id = c.org_id AND (w.check_id IS NULL OR w.check_id = c.id) AND (${ACTIVE_NOW})) AS in_maintenance
      FROM checks c LEFT JOIN week s ON s.check_id = c.id LEFT JOIN LATERAL (SELECT status, ts, jsonb_array_length(COALESCE(extra->'data'->'locator_fallbacks', '[]'::jsonb)) AS fallbacks FROM runs r WHERE r.check_id = c.id AND NOT r.manual ORDER BY ts DESC LIMIT 1) l ON true WHERE c.org_id = $1 ORDER BY c.name`,
      [U(req).orgId],
    );
    const [[hist, hist24, envs], board] = await Promise.all([
      side,
      checkBoard(db, U(req).orgId, rows),
    ]);
    // the default team's admin can try VantageProbe on sample data before connecting anything, and take it out again
    const sample =
      U(req).perms?.has('*') && (await onDefaultTeam(U(req).orgId))
        ? rows.some((c) => c.name.endsWith('(demo)'))
          ? ('remove' as const)
          : (await canLoadDemo(db))
            ? ('load' as const)
            : undefined
        : undefined;
    const q = req.query as Input;
    return page(
      reply,
      P.checksPage(
        U(req),
        rows,
        hist,
        String(q.type ?? ''),
        String(q.q ?? ''),
        String(q.group ?? ''),
        {
          tag: String(q.tag ?? ''),
          envs: envs.rows,
          ok: String(q.ok ?? ''),
          err: String(q.err ?? ''),
          page: Number(q.page) || 1,
          hist24,
          sample,
          board,
          state: String(q.state ?? ''),
          order: String(q.order ?? ''),
        },
      ),
    );
  });

  const groupNames = (org: string) =>
    db
      .query(
        `SELECT DISTINCT group_name FROM checks WHERE group_name IS NOT NULL AND org_id = $1 ORDER BY 1`,
        [org],
      )
      .then((r) => r.rows.map((x) => x.group_name as string));
  const siteChoices = async (org: string, checkId?: string) =>
    (
      await db.query<SiteChoice>(
        `SELECT a.site, count(*)::int AS agents, count(*) FILTER (WHERE a.enabled AND a.last_seen > now() - interval '90 seconds')::int AS online,
      (SELECT CASE WHEN cs.every_agent THEN 'all' ELSE 'one' END FROM check_sites cs WHERE cs.check_id = $1 AND cs.site = a.site) AS mode,
      (array_agg(a.name ORDER BY a.name))[1:5] AS members
    FROM agents a WHERE a.site <> '' AND NOT a.system AND a.org_id = $2 GROUP BY a.site ORDER BY a.site`,
        [checkId ?? null, org],
      )
    ).rows;
  const agentChoices = (org: string) =>
    db
      .query<AgentChoice>(
        'SELECT id, name, site, browser FROM agents WHERE org_id = $1 AND NOT system ORDER BY name',
        [org],
      )
      .then((r) => r.rows);

  // the tests of this team's repository, so a browser check can name one from a list
  const specChoices = async (req: FastifyRequest) =>
    (await (await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug))).files())
      .filter((f) => f.spec)
      .map((f) => f.path);

  /** What applies to a browser check's test: read from the test and the repository's configuration. */
  const specInfo = async (
    req: FastifyRequest,
    spec: string,
    side: CheckSide,
    config: Record<string, unknown> = {},
  ) => {
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    const read = (p: string) => repo.read(p).catch(() => null);
    const team = await teamBrowserSettings(db, U(req).orgId);
    const settings = applyChoices(
      parseSettings(spec ? await read(spec) : null, await read('playwright.config.ts')),
      config,
      team,
    );
    const out = explain(
      settings,
      {
        ...side,
        screenshots: screenshotChoice(config, team),
        filmstrip: filmstripMode(config, team),
      },
      spec,
    );
    if (spec) {
      const named = await secretsInTest(read, spec);
      const defined = new Set(
        (await db.query('SELECT name FROM secrets WHERE org_id = $1', [U(req).orgId])).rows.map(
          (r) => r.name as string,
        ),
      );
      out.secrets = [...named].sort().map((name) => ({ name, defined: defined.has(name) }));
    }
    return out;
  };

  /** What the check is built from, for its page: the test, the variables, the secrets and the proxy it names. */
  const usesOf = async (
    req: FastifyRequest,
    c: {
      type?: string;
      target: string;
      config: Record<string, unknown> | null;
      environment_id?: string | null;
    },
  ) => {
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    const spec = typeof c.config?.spec === 'string' ? c.config.spec : '';
    const files = spec ? new Set((await repo.files()).map((f) => f.path)) : new Set<string>();
    return checkUses(db, U(req).orgId, c, {
      testSecrets: spec
        ? await secretsInTest((p) => repo.read(p).catch(() => null), spec)
        : new Set<string>(),
      hasTest: (p) => files.has(p),
      teamSettings: c.type === 'browser' ? await teamBrowserSettings(db, U(req).orgId) : null,
    });
  };

  // the settings panel of the check form, redrawn as the test, the timeout or the screenshot options change
  ui.get('/checks/spec-settings', async (req, reply) => {
    const q = req.query as Input;
    const spec = String(q.spec ?? '').slice(0, 200);
    const timeout = Math.min(600, Math.max(1, Math.round(Number(q.timeout)) || 60));
    const html = String(
      settingsPanel(
        await specInfo(
          req,
          spec,
          { timeout_seconds: timeout, visual: q.visual === '1' },
          cleanSettings(q), // the browser settings as they stand in the form
        ),
      ),
    );
    return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(html);
  });

  const formExtras = async (req: FastifyRequest) => {
    const org = U(req).orgId;
    return {
      specs: await specChoices(req),
      teamBrowser: await teamBrowserSettings(db, org),
      environments: (
        await db.query<Pick<EnvironmentRow, 'id' | 'name'>>(
          'SELECT id, name FROM environments WHERE org_id = $1 ORDER BY position, lower(name)',
          [org],
        )
      ).rows,
      varNames: (
        await db.query(
          'SELECT name FROM variables WHERE org_id = $1 AND env_id IS NULL ORDER BY lower(name) LIMIT 5000',
          [org],
        )
      ).rows.map((r) => r.name as string),
      secretNames: (
        await db.query('SELECT name FROM secrets WHERE org_id = $1 ORDER BY name LIMIT 5000', [org])
      ).rows.map((r) => r.name as string),
      proxyNames: (await listProxyProfiles(db, org)).map((p) => p.name),
    };
  };
  ui.get('/checks/new', async (req, reply) =>
    page(
      reply,
      P.checkFormPage(U(req), {
        ...(await formExtras(req)),
        agents: await agentChoices(U(req).orgId),
        sites: await siteChoices(U(req).orgId),
        assigned: [],
        groups: await groupNames(U(req).orgId),
        // a link can open the form on a kind of check ("Create an Agent mesh check")
        values: P.TYPES.includes(String((req.query as Input).type ?? ''))
          ? { type: String((req.query as Input).type) }
          : undefined,
      }),
    ),
  );

  const saveCheck = async (
    id: string | null,
    body: Input,
    org: string,
    actor: string,
    groups: string[] | null = null,
  ) => {
    const cid = await saveCheckDb(db, id, body, org, groups);
    await recordVersion(db, org, cid, actor);
    return cid;
  };

  ui.post('/checks', async (req, reply) => {
    const b = req.body as Input;
    try {
      return reply.redirect(
        `/checks/${await saveCheck(null, b, U(req).orgId, U(req).name, U(req).groups ?? null)}`,
      );
    } catch (e) {
      if (!(e instanceof FormError)) throw e;
      return page(
        reply.code(400),
        P.checkFormPage(U(req), {
          ...(await formExtras(req)),
          groups: await groupNames(U(req).orgId),
          agents: await agentChoices(U(req).orgId),
          sites: await siteChoices(U(req).orgId),
          assigned: asArray(b.agent_ids),
          error: e.message,
          values: b,
        }),
      );
    }
  });

  const loadCheck = async (req: FastifyRequest, id: string) =>
    isUuid(id)
      ? (
          await db.query<CheckWithEnvironment>(
            'SELECT c.*, (SELECT e.name FROM environments e WHERE e.id = c.environment_id) AS environment_name FROM checks c WHERE c.id = $1 AND c.org_id = $2',
            [id, U(req).orgId],
          )
        ).rows[0]
      : undefined;

  ui.get('/checks/:id/run-details', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return reply.code(404).send('Check not found');
    const uid = String((req.query as Input).uid ?? '');
    const run = /^job-\d+$/.test(uid)
      ? (
          await db.query<RunRow>(
            'SELECT * FROM runs WHERE uid = $1 AND check_id = $2 AND org_id = $3',
            [uid, c.id, U(req).orgId],
          )
        ).rows[0]
      : undefined;
    if (!run) return reply.code(404).send('Run not found');
    const files = await listFiles(cfg, run.uid);
    const extras = await runExtras(db, U(req).orgId, run, 'browser', files);
    const perf = (
      await db.query<PagePerfRow>('SELECT * FROM page_perf WHERE run_uid = $1 ORDER BY page', [
        run.uid,
      ])
    ).rows;
    return reply
      .header('cache-control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(
        String(
          runDetails(
            {
              run,
              files,
              perf,
              net: networkStrip(
                (
                  await db.query<HopRow>('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [
                    run.uid,
                  ])
                ).rows,
                run,
              ),
              ...extras,
              expectQuality: c.type === 'browser' && c.config?.quality !== false,
            },
            can(U(req), 'checks.edit'),
          ),
        ),
      );
  });

  ui.get('/checks/:id', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return reply.code(404).send('Check not found');
    const q = req.query as Input;
    const [latest, runs, changes, assigned, agentsSeen, sitesAssigned] = await Promise.all([
      db.query<LatestRunRow>(
        `SELECT uid, agent_name AS agent_id, agent_site, status, error, duration_ms, dest_loss_pct, extract(epoch from now() - ts) AS age
                FROM run_latest WHERE check_id = $1 ORDER BY agent_uuid`,
        [c.id],
      ),
      db.query<CheckRunRow>(
        'SELECT uid, ts, test_id, agent_id, status, error, duration_ms, dest_loss_pct, retry, manual, maintenance FROM runs WHERE check_id = $1 ORDER BY ts DESC LIMIT 200',
        [c.id],
      ),
      db.query<PathChange>(
        `SELECT * FROM (SELECT uid, ts, agent_id, path_sig, lag(path_sig) OVER (PARTITION BY agent_uuid ORDER BY ts) AS prev
                FROM runs WHERE check_id = $1 AND path_sig IS NOT NULL) x WHERE prev IS NOT NULL AND prev <> path_sig ORDER BY ts DESC LIMIT 20`,
        [c.id],
      ),
      db.query<Pick<AgentRow, 'name'>>(
        'SELECT a.name FROM check_agents ca JOIN agents a ON a.id = ca.agent_id WHERE ca.check_id = $1 ORDER BY a.name',
        [c.id],
      ),
      db.query<{ agent_id: string }>(
        'SELECT agent_name AS agent_id FROM run_latest WHERE check_id = $1 ORDER BY agent_name',
        [c.id],
      ),
      db.query<{ site: string; every_agent: boolean }>(
        'SELECT site, every_agent FROM check_sites WHERE check_id = $1 ORDER BY site',
        [c.id],
      ),
    ]);
    // The tabs show one agent at a time: the one asked for, otherwise whoever reported last.
    const wanted = typeof q.agent === 'string' ? q.agent : '';
    // a run can be asked for by its id (the link to a run lands here): then the tabs show that run, and its agent
    const asked = typeof q.run === 'string' && /^job-\d+$/.test(q.run) ? q.run : '';
    let pick = runs.rows.find((r) => r.uid === asked);
    if (asked && !pick)
      pick = (
        await db.query<CheckRunRow>(
          'SELECT uid, ts, test_id, agent_id, status, error, duration_ms, dest_loss_pct, retry FROM runs WHERE uid = $1 AND check_id = $2',
          [asked, c.id],
        )
      ).rows[0];
    pick ??= runs.rows.find((r) => r.agent_id === wanted) ?? runs.rows[0];
    let sel = null;
    let stepHistory: StepPoint[] = [];
    let agentRuns: CheckRunRow[] = [];
    if (pick) {
      const run = (await db.query<RunRow>('SELECT * FROM runs WHERE uid = $1', [pick.uid])).rows[0];
      const [steps, perf, hops, requests, files, hist] = await Promise.all([
        db.query<StepRow>(
          "SELECT step, ms FROM run_steps WHERE run_uid = $1 ORDER BY (step = 'TOTAL'), step",
          [run.uid],
        ),
        db.query<PagePerfRow>('SELECT * FROM page_perf WHERE run_uid = $1 ORDER BY page', [
          run.uid,
        ]),
        db.query<HopRow>('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [run.uid]),
        db.query<RunRequestRow>('SELECT * FROM run_requests WHERE run_uid = $1 ORDER BY seq', [
          run.uid,
        ]),
        listFiles(cfg, run.uid),
        db.query<StepPoint>(
          `WITH last AS (SELECT uid, ts, status, duration_ms FROM runs WHERE check_id = $1 AND agent_id = $2 ORDER BY ts DESC LIMIT 120)
                  SELECT l.uid, l.ts, l.status, l.duration_ms, s.step, s.ms FROM last l JOIN run_steps s ON s.run_uid = l.uid ORDER BY l.ts`,
          [c.id, run.agent_id],
        ),
      ]);
      sel = {
        run,
        steps: steps.rows,
        perf: perf.rows,
        hops: hops.rows,
        requests: requests.rows,
        files,
        score: await scoreOf(db, run, perf.rows).catch(() => null),
        usual:
          c.type !== 'browser' && run.agent_uuid
            ? Object.fromEntries(
                await usualSteps(db, c.id, run.agent_uuid).catch(() => new Map<string, number>()),
              )
            : undefined,
        ...(c.type === 'browser'
          ? await runExtras(db, U(req).orgId, run, 'browser', files)
          : { story: await failureStory(db, U(req).orgId, run, c.type, files).catch(() => null) }),
        routes: run.agent_id
          ? {
              path: await pathHistory(db, c.id, run.agent_id).catch(() => null),
              proxy: await proxyHistory(db, c.id, run.agent_id).catch(() => null),
              network: await agentNetwork(db, run.agent_id).catch(() => null),
            }
          : undefined,
      };
      stepHistory = normalizeHistory(hist.rows);
      agentRuns = (
        await db.query<CheckRunRow>(
          'SELECT uid, ts, test_id, agent_id, status, error, duration_ms, dest_loss_pct FROM runs WHERE check_id = $1 AND agent_id = $2 ORDER BY ts DESC LIMIT 300',
          [c.id, run.agent_id],
        )
      ).rows;
    }
    // the period the page is about (the quick range or the stretch picked above the chart): the chart and the numbers above it show the same one
    const win = parseWindow(req.query as Input);
    const [overview, stats] = await Promise.all([
      checkOverview(db, U(req).orgId, c.id),
      windowStats(db, U(req).orgId, c.id, win),
    ]);
    const rangeSpec = overview ? await checkSeries(db, U(req).orgId, c.id, win.from, win.to) : null;
    const grid =
      overview && c.type !== 'heartbeat'
        ? await locationGrid(db, U(req).orgId, c.id, win.from, win.to)
        : null;
    // Non-browser checks open the Transaction tab with every phase drawn beside the transaction time; the Overview keeps the single line.
    const txSpec =
      overview && sel && c.type !== 'browser'
        ? await checkSeriesMulti(
            db,
            U(req).orgId,
            c.id,
            win.from,
            win.to,
            parseMetrics([
              'total',
              ...arrangeSteps(normalizeSteps(sel.steps))
                .filter((x) => x.step.toUpperCase() !== 'TOTAL')
                .map((x) => `step:${x.step}`),
            ]),
            String(sel.run.agent_id ?? ''),
            c.type,
          )
        : null;
    // The Network tab opens on loss (the destination's, and the proxy's when the run went through one), with the other network measures one choice away.
    const seen = overview && sel ? await netSeen(db, U(req).orgId, c.id) : null;
    const netOverview =
      overview && sel && seen
        ? await checkOverview(db, U(req).orgId, c.id, netOptions(seen).defaults[0])
        : null;
    const netSpec =
      overview && sel && seen
        ? await checkSeriesMulti(
            db,
            U(req).orgId,
            c.id,
            win.from,
            win.to,
            netOptions(seen).defaults,
            String(sel.run.agent_id ?? ''),
          )
        : null;
    // Alert bands and change markers cover everything the overview strip can reach, so they are
    // there wherever the window is moved.
    const since = new Date(
      Math.min(
        Date.now() - 3600_000,
        overview?.from ?? Infinity,
        ...runs.rows.map((r) => new Date(r.ts).getTime()),
        ...agentRuns.map((r) => new Date(r.ts).getTime()),
      ),
    );
    // API checks are judged by completion and transaction time, averaged over the last day.
    const apiStats =
      c.type === 'api'
        ? (
            await db.query(
              `SELECT avg((extra #>> '{data,completion_pct}')::float8) AS completion, avg((extra #>> '{data,transaction_ms}')::float8) AS tx, count(*)::int AS runs
                 FROM runs WHERE check_id = $1 AND ts > now() - interval '24 hours' AND NOT COALESCE(maintenance, false) AND NOT COALESCE(manual, false) AND extra #>> '{data,completion_pct}' IS NOT NULL`,
              [c.id],
            )
          ).rows[0]
        : null;
    // Run with options: every enabled agent of the team, whether this check normally runs there, and whether it can run it now
    const runChoices =
      can(U(req), 'checks.run') && c.type !== 'heartbeat'
        ? (
            await db.query<RunChoice>(
              `SELECT a.id, a.name, a.site, a.browser, (a.last_seen > now() - interval '90 seconds') AS online,
                      ($2::boolean OR EXISTS (SELECT 1 FROM check_agents ca WHERE ca.check_id = $1 AND ca.agent_id = a.id)
                        OR EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = $1 AND cs.site = a.site)) AS assigned
                 FROM agents a WHERE a.org_id = $3 AND a.enabled ORDER BY 6 DESC, a.name LIMIT 500`,
              [c.id, c.all_agents, U(req).orgId],
            )
          ).rows
        : [];
    return page(
      reply,
      P.checkDetailPage(U(req), {
        runChoices,
        base: baseUrl(req),
        beyond: await beyondAgents(db, U(req).orgId, c).catch(() => null),
        apiStats: apiStats
          ? { completion: apiStats.completion, transactionMs: apiStats.tx, runs: apiStats.runs }
          : null,
        check: c,
        latest: latest.rows,
        runs: runs.rows,
        changes: changes.rows,
        assigned: assigned.rows,
        overview,
        win,
        stats,
        rangeSpec,
        grid,
        txSpec,
        netSpec,
        netOverview,
        netSeen: seen,
        sel,
        stepHistory,
        agentRuns,
        agents: agentsSeen.rows.map((r) => r.agent_id),
        agentHue: Object.fromEntries(await agentColors(db, U(req).orgId, c.id)),
        alerting: (
          await db.query(
            `SELECT DISTINCT a.name FROM alert_state st JOIN agents a ON a.id = st.agent_id WHERE st.check_id = $1 AND st.state = 'firing'`,
            [c.id],
          )
        ).rows.map((r) => String(r.name)),
        sitesAssigned: sitesAssigned.rows,
        bands: await overlayBands(db, U(req).orgId, c.id, since, new Date()),
        limits: await alertLimits(db, U(req).orgId, c.id),
        slowRule:
          (
            await db.query(
              `SELECT 1 FROM alert_rules WHERE org_id = $1 AND enabled AND kind = 'duration_anomaly' AND (check_id = $2 OR check_id IS NULL) LIMIT 1`,
              [U(req).orgId, c.id],
            )
          ).rowCount! > 0,
        uses: await usesOf(req, c),
        origin:
          c.type === 'browser'
            ? settingsOrigin(c.config, await teamBrowserSettings(db, U(req).orgId))
            : undefined,
        events: [
          ...(await changeEvents(db, U(req).orgId, c.id, since, new Date())),
          ...(await changesForCheck(db, U(req).orgId, c.id, since, new Date())),
        ].sort((a, b) => a.t - b.t),
        alerts: await alertsOfCheck(db, U(req).orgId, c.id),
        versions: await listVersions(db, U(req).orgId, c.id),
        current: await snapshotOf(db, U(req).orgId, c.id),
        opened: !!asked && sel?.run.uid === asked,
        flash: { ok: String(q.ok ?? ''), err: String(q.err ?? '') },
        settings:
          c.type === 'browser' && c.config?.spec
            ? settingsPanel(
                await specInfo(
                  req,
                  String(c.config.spec),
                  {
                    timeout_seconds: c.timeout_seconds,
                    visual: !!c.config.visual,
                  },
                  c.config as Record<string, unknown>,
                ),
              )
            : undefined,
      }),
    );
  });

  ui.get('/checks/:id/edit', async (req, reply) => {
    const c = await loadCheck(req, param(req, 'id'));
    if (!c) return reply.code(404).send('Check not found');
    const assigned = (
      await db.query('SELECT agent_id FROM check_agents WHERE check_id = $1', [c.id])
    ).rows.map((r) => r.agent_id);
    return page(
      reply,
      P.checkFormPage(U(req), {
        ...(await formExtras(req)),
        check: c,
        groups: await groupNames(U(req).orgId),
        agents: await agentChoices(U(req).orgId),
        sites: await siteChoices(U(req).orgId, c.id),
        assigned,
      }),
    );
  });

  ui.post('/checks/:id', async (req, reply) => {
    const id = param(req, 'id');
    const b = req.body as Input;
    const c = await loadCheck(req, id);
    if (!c) return reply.code(404).send('Check not found');
    try {
      await saveCheck(id, b, U(req).orgId, U(req).name, U(req).groups ?? null);
      return reply.redirect(`/checks/${id}`);
    } catch (e) {
      if (!(e instanceof FormError)) throw e;
      return page(
        reply.code(400),
        P.checkFormPage(U(req), {
          ...(await formExtras(req)),
          check: c,
          groups: await groupNames(U(req).orgId),
          agents: await agentChoices(U(req).orgId),
          sites: await siteChoices(U(req).orgId, c.id),
          assigned: asArray(b.agent_ids),
          error: e.message,
          values: b,
        }),
      );
    }
  });

  // Administrators: watch this server itself (two checks, a real-user site for its pages, an app entry). Safe to press twice.
  const onDefaultTeam = async (org: string) =>
    (await db.query<{ id: string }>('SELECT default_org() AS id')).rows[0]?.id === org;
  ui.post('/sample-data', async (req, reply) => {
    if (!U(req).perms?.has('*') || !(await onDefaultTeam(U(req).orgId)))
      return reply.code(403).send('Only an admin of the first team can load sample data.');
    if (!(await canLoadDemo(db)))
      return reply.redirect(
        `/checks?err=${encodeURIComponent('This team already has checks of its own, so sample data was not added.')}`,
      );
    await asSystem(() => seedDemo(db, cfg.artifactDir, undefined, cfg.testsDir));
    return reply.redirect('/insights?hours=72');
  });
  ui.post('/sample-data/remove', async (req, reply) => {
    if (!U(req).perms?.has('*') || !(await onDefaultTeam(U(req).orgId)))
      return reply.code(403).send('Only an admin of the first team can remove sample data.');
    const r = await asSystem(() => removeDemo(db, cfg.testsDir));
    return reply.redirect(
      `/checks?ok=${encodeURIComponent(`Sample data removed (${r.checks} checks, ${r.runs} runs).`)}`,
    );
  });

  ui.post('/self-monitoring', async (req, reply) => {
    try {
      const r = await setUpSelfMonitoring(db, baseUrl(req));
      await loadSelfRum(db);
      return reply.redirect(
        `/checks?ok=${encodeURIComponent(r.created.length ? `Now watching VantageProbe itself: ${r.created.join(', ')}.` : 'VantageProbe is already being watched.')}`,
      );
    } catch (e) {
      return reply.redirect(`/checks?err=${encodeURIComponent((e as Error).message)}`);
    }
  });

  ui.post('/checks/:id/toggle', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id)) {
      await db.query(
        'UPDATE checks SET enabled = NOT enabled, updated_at = now() WHERE id = $1 AND org_id = $2',
        [id, U(req).orgId],
      );
      await recordVersion(db, U(req).orgId, id, U(req).name);
    }
    return reply.redirect(
      String(req.headers.referer ? new URL(String(req.headers.referer)).pathname : '/checks'),
    );
  });

  // Version history: restore a check to an earlier version, or clone one as a new (paused) check.
  ui.post('/checks/:id/versions/:n/restore', async (req, reply) => {
    const id = param(req, 'id');
    const ver = Number(param(req, 'n'));
    if (!isUuid(id) || !Number.isInteger(ver) || !(await loadCheck(req, id)))
      return reply.code(404).send('Check not found');
    const r = await restoreVersion(db, U(req).orgId, id, ver, U(req).name);
    const msg = r.ok
      ? `Restored version ${ver}.${r.notes.length ? ' ' + r.notes.join(' ') : ''}`
      : r.notes.join(' ');
    return reply.redirect(
      `/checks/${id}?${r.ok ? 'ok' : 'err'}=${encodeURIComponent(msg)}#history`,
    );
  });
  ui.post('/checks/:id/versions/:n/clone', async (req, reply) => {
    const id = param(req, 'id');
    const ver = Number(param(req, 'n'));
    if (!isUuid(id) || !Number.isInteger(ver) || !(await loadCheck(req, id)))
      return reply.code(404).send('Check not found');
    const nid = await cloneVersion(db, U(req).orgId, id, ver, U(req).name);
    if (!nid) return reply.code(404).send('Version not found');
    return reply.redirect(
      `/checks/${nid}?ok=${encodeURIComponent(`Created a paused copy from version ${ver}. Resume it when you are ready.`)}`,
    );
  });

  // Group actions: run, pause or resume every check in a group.
  ui.post('/checks/:id/duplicate', async (req, reply) => {
    const id = param(req, 'id');
    const nid = isUuid(id) ? await duplicateCheck(db, U(req).orgId, id, U(req).name) : null;
    if (!nid) return reply.code(404).send('Check not found');
    return reply.redirect(
      `/checks/${nid}?ok=${encodeURIComponent('Created a paused copy. Adjust it, then resume it.')}`,
    );
  });
  // Act on several checks at once. Only this team's checks can be named; every change is recorded
  // in each check's history.
  ui.post('/checks/bulk', async (req, reply) => {
    const b = req.body as Input;
    const org = U(req).orgId;
    const ids = [...new Set(asArray(b.ids).filter((x: string) => isUuid(x)))].slice(
      0,
      500,
    ) as string[];
    const back = (msg: string, err = false) =>
      reply.redirect(`/checks?${err ? 'err' : 'ok'}=${encodeURIComponent(msg)}`);
    if (!ids.length) return back('Select at least one check.', true);
    const mine = (
      await db.query('SELECT id FROM checks WHERE org_id = $1 AND id = ANY($2)', [org, ids])
    ).rows.map((r) => r.id as string);
    const n = mine.length;
    const s = n === 1 ? '' : 's';
    const act = String(b.do ?? '');
    try {
      if (act === 'pause' || act === 'resume') {
        const ch = (
          await db.query(
            'UPDATE checks SET enabled = $3, updated_at = now() WHERE org_id = $1 AND id = ANY($2) AND enabled <> $3 RETURNING id',
            [org, mine, act === 'resume'],
          )
        ).rows.map((r) => r.id as string);
        await recordVersions(db, org, ch, U(req).name);
        return back(
          `${act === 'pause' ? 'Paused' : 'Resumed'} ${ch.length} check${ch.length === 1 ? '' : 's'}.`,
        );
      }
      if (act === 'run') {
        const r = await enqueueNow(
          db,
          'c.enabled AND c.org_id = $1 AND c.id = ANY($2)',
          [org, mine],
          U(req).name,
        );
        return back(
          r.length
            ? `Started ${r.length} on-demand run${r.length === 1 ? '' : 's'} for ${n} check${s}. They are tests: results appear on each check, and do not count toward alerts or availability.`
            : `Nothing to start: the ${n} check${s} ha${n === 1 ? 's' : 've'} no agent assigned.`,
        );
      }
      if (act === 'delete') {
        await db.query('DELETE FROM checks WHERE org_id = $1 AND id = ANY($2)', [org, mine]);
        return back(`Deleted ${n} check${s}.`);
      }
      if (act === 'group') {
        const g = String(b.value ?? '')
          .trim()
          .slice(0, 60);
        await db.query(
          'UPDATE checks SET group_name = $3, updated_at = now() WHERE org_id = $1 AND id = ANY($2)',
          [org, mine, g || null],
        );
        await recordVersions(db, org, mine, U(req).name);
        return back(
          g ? `Moved ${n} check${s} to group ${g}.` : `Removed ${n} check${s} from their group.`,
        );
      }
      if (act === 'tag_add' || act === 'tag_remove') {
        const tags = parseTags(b.value);
        if (!tags.length) return back('Enter at least one tag.', true);
        await db.query(
          act === 'tag_add'
            ? `UPDATE checks SET tags = (SELECT COALESCE(array_agg(DISTINCT t ORDER BY t), '{}') FROM unnest(tags || $3::text[]) t), updated_at = now() WHERE org_id = $1 AND id = ANY($2)`
            : `UPDATE checks SET tags = ARRAY(SELECT t FROM unnest(tags) t WHERE NOT t = ANY($3)), updated_at = now() WHERE org_id = $1 AND id = ANY($2)`,
          [org, mine, tags],
        );
        await recordVersions(db, org, mine, U(req).name);
        return back(
          `${act === 'tag_add' ? 'Tagged' : 'Untagged'} ${n} check${s} (${tags.join(', ')}).`,
        );
      }
      if (act === 'environment') {
        const e = String(b.value ?? '');
        const envId = e
          ? isUuid(e)
            ? (
                await db.query('SELECT id FROM environments WHERE id = $1 AND org_id = $2', [
                  e,
                  org,
                ])
              ).rows[0]?.id
            : null
          : null;
        if (e && !envId) return back('Unknown environment.', true);
        await db.query(
          'UPDATE checks SET environment_id = $3, updated_at = now() WHERE org_id = $1 AND id = ANY($2)',
          [org, mine, envId],
        );
        await recordVersions(db, org, mine, U(req).name);
        return back(`Set the environment of ${n} check${s}.`);
      }
    } catch (e) {
      if (e instanceof FormError) return back(e.message, true);
      throw e;
    }
    return back('Choose an action.', true);
  });
  ui.post('/groups/action', async (req, reply) => {
    const b = req.body as Input;
    const g = String(b.group ?? '');
    if (g) {
      if (b.do === 'pause' || b.do === 'resume') {
        const ids = (
          await db.query(
            'UPDATE checks SET enabled = $2, updated_at = now() WHERE group_name = $1 AND org_id = $3 AND enabled <> $2 RETURNING id',
            [g, b.do === 'resume', U(req).orgId],
          )
        ).rows.map((r) => r.id as string);
        await recordVersions(db, U(req).orgId, ids, U(req).name);
      }
      if (b.do === 'run')
        await enqueueNow(
          db,
          'c.group_name = $1 AND c.enabled AND c.org_id = $2',
          [g, U(req).orgId],
          U(req).name,
        );
    }
    return reply.redirect(`/checks?group=${encodeURIComponent(g)}`);
  });

  ui.post('/checks/:id/run-now', async (req, reply) => {
    const id = param(req, 'id');
    const b = (req.body ?? {}) as Input;
    // "Run with options": the agents ticked (any of the team's, assigned to the check or not) and a time limit for this run
    const opts = await runOptions(
      db,
      U(req).orgId,
      b.choose === '1' ? asArray(b.agents) : [],
      b.timeout_seconds,
    );
    if (b.choose === '1' && !opts.agents?.length)
      return reply.redirect(
        `/checks/${id}?err=${encodeURIComponent('Pick at least one agent to run the test on.')}`,
      );
    const runs = isUuid(id)
      ? await enqueueNow(db, 'c.id = $1 AND c.org_id = $2', [id, U(req).orgId], U(req).name, opts)
      : [];
    // The page asks for JSON and watches the runs; without scripts the redirect carries the same
    // job ids and the page does the watching.
    if (String(req.headers.accept ?? '').includes('application/json')) return reply.send({ runs });
    return reply.redirect(
      runs.length
        ? `/checks/${id}/live?jobs=${runs.map((r) => r.job_id).join(',')}`
        : `/checks/${id}/live`,
    );
  });
  ui.get('/favicon.ico', async (_req, reply) =>
    reply
      .header('content-type', 'image/x-icon')
      .header('cache-control', 'public, max-age=86400')
      .send(fs.readFileSync(path.resolve(__dirname, '..', '..', 'public', 'favicon.ico'))),
  );
  registerLive(ui, db, page);
  // Cancel on-demand tests that are waiting or running (the live page's button).
  ui.post('/checks/:id/live/cancel', async (req, reply) => {
    const id = param(req, 'id');
    const body = (req.body ?? {}) as Input;
    const jobs = String(body.jobs ?? (req.query as Input).jobs ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, 50);
    const owned = isUuid(id)
      ? (
          await db.query('SELECT id FROM jobs WHERE id = ANY($1::bigint[]) AND check_id = $2', [
            jobs,
            id,
          ])
        ).rows.map((r) => Number(r.id))
      : [];
    const cancelled = await cancelRuns(db, U(req).orgId, owned);
    return reply.send({ cancelled });
  });
  registerTxView(ui, db, (uid) => listFiles(cfg, uid));
  // The strip under the range buttons for one measure (the first the picker has chosen), over the same history as the strip the page opened with.
  ui.get('/checks/:id/overview', async (req, reply) => {
    const id = param(req, 'id');
    if (
      !isUuid(id) ||
      !(await db.query('SELECT 1 FROM checks WHERE id = $1 AND org_id = $2', [id, U(req).orgId]))
        .rowCount
    )
      return reply.code(404).send({ error: 'not found' });
    const ov = await checkOverview(
      db,
      U(req).orgId,
      id,
      parseMetrics((req.query as Input).metric)[0],
    );
    return reply.send(ov ?? { points: [], fails: [] });
  });
  ui.get('/checks/:id/series', async (req, reply) => {
    const id = param(req, 'id');
    const q = req.query as Input;
    const to = new Date(String(q.to ?? ''));
    const from = new Date(String(q.from ?? ''));
    if (
      !isUuid(id) ||
      Number.isNaN(to.getTime()) ||
      Number.isNaN(from.getTime()) ||
      to <= from ||
      to.getTime() - from.getTime() > 366 * 86400_000
    )
      return reply
        .code(400)
        .send({ error: 'from and to must be times, from before to, within a year' });
    const kind = (
      await db.query<{ type: string }>('SELECT type FROM checks WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ])
    ).rows[0];
    if (!kind) return reply.code(404).send({ error: 'not found' });
    return reply.send(
      await checkSeriesMulti(
        db,
        U(req).orgId,
        id,
        from,
        to,
        parseMetrics(q.metric),
        typeof q.agent === 'string' ? q.agent.slice(0, 200) : undefined,
        kind.type,
      ),
    );
  });
  // every place at once for the period shown, as HTML for the check page to swap in when the period changes
  ui.get('/checks/:id/grid', async (req, reply) => {
    const id = param(req, 'id');
    if (!isUuid(id)) return reply.code(404).send('');
    const ok = await db.query('SELECT 1 FROM checks WHERE id = $1 AND org_id = $2', [
      id,
      U(req).orgId,
    ]);
    if (!ok.rowCount) return reply.code(404).send('');
    const win = parseWindow(req.query as Input);
    const g = await locationGrid(db, U(req).orgId, id, win.from, win.to);
    return reply.type('text/html; charset=utf-8').send(String(locationGridHtml(id, g)));
  });
  ui.get('/checks/:id/run-status', async (req, reply) => {
    const ids = String((req.query as Input).jobs ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n))
      .slice(0, 200);
    return reply.send({ runs: await runProgress(db, U(req).orgId, ids) });
  });

  ui.post('/checks/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM checks WHERE id = $1 AND org_id = $2', [id, U(req).orgId]);
    return reply.redirect('/checks');
  });
}
