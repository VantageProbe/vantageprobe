/* eslint-disable @typescript-eslint/no-explicit-any */
import { failureStory } from './explain';
import type { FastifyRequest } from 'fastify';
import { recentChangesText } from './changes';
import { explainRun, usualSteps } from './why';
import * as P from './pages';
import type { Input } from './views';
import { listFiles } from './checkform';
import { scoreOf } from './runscore';
import { evidenceFor } from './evidence';
import { decodePng } from './png';
import { MAX_SHOT_BYTES } from './visualrun';
import type { UiKit } from './uikit';
import { param } from './input';
import {
  compareNothingPage,
  comparePage,
  comparePresets,
  defaultPreset,
  diffRuns,
} from './runcompare';
import { SCOPE } from './changes';
import { arrangeSteps, normalizeSteps } from './stepphases';
import { agentNetwork, pathHistory, proxyHistory } from './routehistory';
import type {
  AgentRow,
  CheckRow,
  HopRow,
  PagePerfRow,
  RunRequestRow,
  RunRow,
  VisualResultRow,
} from './dbtypes';
import type { RunListRow, StepRow } from './pages.runblocks';
import type { RunsSummary } from './pages.rundetail';

export function registerRunRoutes(k: UiKit): void {
  const { ui, db, cfg, page, U } = k;
  // ---------- runs ----------
  // Results explorer: filter every run, page through them, export what you see.
  const RUN_RANGES: Record<string, number> = {
    '1h': 1,
    '6h': 6,
    '24h': 24,
    '7d': 168,
    '30d': 720,
    '90d': 2160,
  };
  const runFilter = (req: FastifyRequest) => {
    // only text values count: a repeated parameter or a bracketed one is ignored rather than joined into one string
    const f: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query as Input)) if (typeof v === 'string') f[k] = v;
    const where: string[] = ['r.org_id = $1'];
    const args: unknown[] = [U(req).orgId];
    const add = (sql: string, v: unknown) => {
      args.push(v);
      where.push(sql.replace('?', `$${args.length}`));
    };
    // by the check as it is named now, on the check_id index; a run whose check is gone is still found by the name it ran under
    if (f.check) {
      args.push(String(f.check));
      const n = `$${args.length}`;
      where.push(
        `(r.check_id = (SELECT id FROM checks WHERE org_id = $1 AND slug = ${n}) OR (r.check_id IS NULL AND r.test_id = ${n}))`,
      );
    }
    if (f.agent) add('r.agent_id = ?', String(f.agent));
    if (f.site) add('r.agent_site = ?', String(f.site));
    if (f.tag) add('? = ANY(c.tags)', String(f.tag).toLowerCase());
    if (f.status === 'passed' || f.status === 'failed') add('r.status = ?', f.status);
    if (f.flaky === 'on') where.push("r.status = 'passed' AND r.retry > 0");
    if (f.q)
      add(
        "r.error ILIKE '%' || ? || '%'",
        String(f.q)
          .slice(0, 200)
          .replace(/[\\%_]/g, '\\$&'),
      );
    if (Number(f.min_ms) > 0) add('r.duration_ms >= ?', Math.floor(Number(f.min_ms)));
    const hours = RUN_RANGES[String(f.range ?? '24h')] ?? 24;
    add('r.ts > now() - make_interval(hours => ?)', hours);
    return {
      where: where.join(' AND '),
      args,
      f,
      range: RUN_RANGES[String(f.range)] ? String(f.range) : '24h',
    };
  };
  ui.get('/runs', async (req, reply) => {
    const { where, args, f, range } = runFilter(req);
    const off = Math.max(0, Math.floor(Number(f.offset) || 0)),
      size = 50;
    const from = `FROM runs r LEFT JOIN checks c ON c.id = r.check_id WHERE ${where}`;
    const [rows, sum, checks, agents, tags, sites] = await Promise.all([
      db.query<RunListRow>(
        `SELECT r.uid, r.ts, r.test_id, COALESCE(c.name, r.test_id) AS check_name, r.agent_id, r.status, r.error, r.duration_ms, r.retry ${from} ORDER BY r.ts DESC LIMIT ${size + 1} OFFSET ${off}`,
        args,
      ),
      db.query<RunsSummary>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE r.status = 'passed')::int AS passed, count(*) FILTER (WHERE r.status = 'passed' AND r.retry > 0)::int AS flaky,
                       percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) AS p95 ${from}`,
        args,
      ),
      db.query<Pick<CheckRow, 'slug' | 'name'>>(
        'SELECT slug, name FROM checks WHERE org_id = $1 ORDER BY name',
        [U(req).orgId],
      ),
      db.query<Pick<AgentRow, 'name'>>(
        'SELECT name FROM agents WHERE org_id = $1 AND NOT system ORDER BY name',
        [U(req).orgId],
      ),
      db.query('SELECT DISTINCT unnest(tags) AS t FROM checks WHERE org_id = $1 ORDER BY 1', [
        U(req).orgId,
      ]),
      db.query(
        'SELECT DISTINCT site FROM agents WHERE org_id = $1 AND NOT system AND site IS NOT NULL ORDER BY 1',
        [U(req).orgId],
      ),
    ]);
    const qs = new URLSearchParams(
      Object.entries(f)
        .filter(([k, v]) => v && k !== 'offset')
        .map(([k, v]) => [k, String(v)]) as [string, string][],
    ).toString();
    return page(
      reply,
      P.runsPage(U(req), {
        rows: rows.rows.slice(0, size),
        more: rows.rows.length > size,
        offset: off,
        size,
        qs,
        summary: sum.rows[0],
        range,
        checks: checks.rows,
        agents: agents.rows,
        tags: tags.rows.map((r) => r.t),
        sites: sites.rows.map((r) => r.site),
        f,
      }),
    );
  });
  ui.get('/runs.csv', async (req, reply) => {
    const { where, args } = runFilter(req);
    const { rows } = await db.query(
      `SELECT r.ts, r.test_id, r.agent_id, r.agent_site, r.status, r.retry, r.duration_ms, r.error FROM runs r LEFT JOIN checks c ON c.id = r.check_id WHERE ${where} ORDER BY r.ts DESC LIMIT 10000`,
      args,
    );
    const cell = (v: unknown) => {
      let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv =
      [
        'time,check,agent,site,status,retry,duration_ms,error',
        ...rows.map((r) =>
          [r.ts, r.test_id, r.agent_id, r.agent_site, r.status, r.retry, r.duration_ms, r.error]
            .map(cell)
            .join(','),
        ),
      ].join('\r\n') + '\r\n';
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="runs.csv"')
      .send(csv);
  });

  const loadRun = async (req: FastifyRequest, uid: string) =>
    /^job-\d+$/.test(uid)
      ? (
          await db.query<RunRow>('SELECT * FROM runs WHERE uid = $1 AND org_id = $2', [
            uid,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;

  ui.get('/runs/:uid', async (req, reply) => {
    const run = await loadRun(req, param(req, 'uid'));
    if (!run) return reply.code(404).send('Run not found');
    // a browser run is looked at in the check's transaction view, which holds its video, trace and screenshots too: one place, not two
    // a run with a report of its own keeps its page, which is where the report is listed; the rest are read on their check's page
    if (
      (run.suite === 'browser' ||
        ((run.suite === 'http' || run.suite === 'api') && !run.report_path)) &&
      run.check_id
    )
      return reply.redirect(
        `/checks/${run.check_id}?agent=${encodeURIComponent(run.agent_id ?? '')}&run=${encodeURIComponent(run.uid)}#transaction`,
      );
    const [steps, perf, hops, requests, files, visual] = await Promise.all([
      db.query<StepRow>(
        "SELECT step, ms FROM run_steps WHERE run_uid = $1 ORDER BY (step = 'TOTAL'), step",
        [run.uid],
      ),
      db.query<PagePerfRow>('SELECT * FROM page_perf WHERE run_uid = $1 ORDER BY page', [run.uid]),
      db.query<HopRow>('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [run.uid]),
      db.query<RunRequestRow>('SELECT * FROM run_requests WHERE run_uid = $1 ORDER BY seq', [
        run.uid,
      ]),
      listFiles(cfg, run.uid),
      db.query<VisualResultRow>('SELECT * FROM visual_results WHERE run_uid = $1 ORDER BY name', [
        run.uid,
      ]),
    ]);
    const [why, usual] =
      run.check_id && run.agent_uuid
        ? await Promise.all([
            explainRun(db, run.check_id, run.agent_uuid, run.uid).catch(() => ''),
            usualSteps(db, run.check_id, run.agent_uuid).catch(() => new Map<string, number>()),
          ])
        : ['', new Map<string, number>()];
    const changes = run.check_id
      ? await recentChangesText(db, U(req).orgId, run.check_id, 60).catch(() => '')
      : '';
    const score = await scoreOf(db, run, perf.rows).catch(() => null);
    const story = await failureStory(db, U(req).orgId, run, run.suite ?? '', files).catch(
      () => null,
    );
    const check = run.check_id
      ? (
          await db.query<CheckRow>('SELECT * FROM checks WHERE id = $1 AND org_id = $2', [
            run.check_id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    return page(
      reply,
      P.runDetailPage(U(req), {
        run,
        check,
        steps: steps.rows,
        perf: perf.rows,
        hops: hops.rows,
        requests: requests.rows,
        visual: visual.rows,
        routes:
          run.check_id && run.agent_id
            ? {
                path: await pathHistory(db, run.check_id, run.agent_id).catch(() => null),
                proxy: await proxyHistory(db, run.check_id, run.agent_id).catch(() => null),
                network: await agentNetwork(db, run.agent_id).catch(() => null),
              }
            : undefined,
        files,
        why,
        changes,
        story,
        score,
        usual: Object.fromEntries(usual),
      }),
    );
  });

  // Two runs side by side: by default the run against the last run of its check that passed, or against the one picked
  ui.get('/runs/:uid/compare', async (req, reply) => {
    const a = await loadRun(req, param(req, 'uid'));
    if (!a || !a.check_id) return reply.code(404).send('Run not found');
    const q = req.query as Record<string, unknown>;
    const w = q.with;
    const picked = typeof w === 'string' ? await loadRun(req, w) : undefined;
    const presets = await comparePresets(db, a);
    const wanted =
      (typeof q.vs === 'string' ? presets.find((p) => p.key === q.vs) : undefined) ??
      defaultPreset(a, presets);
    const usePick = !!picked && picked.check_id === a.check_id && picked.uid !== a.uid;
    const b = usePick ? picked : wanted ? await loadRun(req, wanted.uid) : undefined;
    // the run picked from the list is also one of the ready-made choices when it is the same run
    const chosen = usePick
      ? (presets.find((p) => p.uid === picked!.uid)?.key ?? null)
      : (wanted?.key ?? null);
    const check = (
      await db.query<CheckRow>('SELECT * FROM checks WHERE id = $1 AND org_id = $2', [
        a.check_id,
        U(req).orgId,
      ])
    ).rows[0];
    const recent = (
      await db.query<Pick<RunRow, 'uid' | 'ts' | 'status' | 'agent_id'>>(
        `SELECT uid, ts, status, agent_id FROM runs WHERE check_id = $1 AND org_id = $2 AND uid <> $3
          AND ts > now() - interval '90 days' ORDER BY ts DESC LIMIT 40`,
        [a.check_id, U(req).orgId, a.uid],
      )
    ).rows;
    if (b && !recent.some((r) => r.uid === b.uid)) recent.push(b);
    const checkName = check?.name ?? 'Check';
    if (!b) return page(reply, compareNothingPage(U(req), a, checkName));
    // in the order they happen, with old runs' ttfb/total turned into the wait and download phases like everywhere else
    const steps = async (uid: string) => ({
      rows: arrangeSteps(
        normalizeSteps(
          (
            await db.query<StepRow>(
              "SELECT step, ms FROM run_steps WHERE run_uid = $1 AND step <> 'TOTAL'",
              [uid],
            )
          ).rows.map((r) => ({ step: String(r.step), ms: Number(r.ms) })),
        ),
      ).map((r) => ({ step: r.step, ms: Number(r.ms) })),
    });
    const hops = (uid: string) =>
      db.query<HopRow>('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [uid]);
    const [lo, hi] = new Date(a.ts) < new Date(b.ts) ? [a.ts, b.ts] : [b.ts, a.ts];
    const [sa, sb, ha, hb, fa, fb, versions, events] = await Promise.all([
      steps(a.uid),
      steps(b.uid),
      hops(a.uid),
      hops(b.uid),
      listFiles(cfg, a.uid),
      listFiles(cfg, b.uid),
      db.query<{ version: number; created_by: string; created_at: Date; changes: unknown }>(
        `SELECT version, created_by, created_at, changes FROM check_versions
          WHERE check_id = $1 AND org_id = $2 AND created_at > $3 AND created_at <= $4 ORDER BY created_at`,
        [a.check_id, U(req).orgId, lo, hi],
      ),
      db.query<{ ts: Date; kind: string; title: string }>(
        `SELECT e.ts, e.kind, e.title FROM change_events e JOIN checks c ON c.id = $1
          WHERE e.org_id = $2 AND e.ts > $3 AND e.ts <= $4 AND ${SCOPE} ORDER BY e.ts LIMIT 20`,
        [a.check_id, U(req).orgId, lo, hi],
      ),
    ]);
    return page(
      reply,
      comparePage(U(req), {
        a,
        b,
        diff: diffRuns(a, b, sa.rows, sb.rows, ha.rows, hb.rows),
        checkName,
        shotsA: fa.shots,
        shotsB: fb.shots,
        versions: versions.rows,
        events: events.rows,
        recent,
        presets,
        chosen,
      }),
    );
  });

  ui.get('/runs/:uid/evidence.md', async (req, reply) => {
    const run = await loadRun(req, param(req, 'uid'));
    if (!run) return reply.code(404).send('Run not found');
    const hops = (await db.query('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [run.uid]))
      .rows;
    return reply
      .type('text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="evidence-${run.uid}.md"`)
      .send(P.evidenceMarkdown({ run, hops, publicUrl: cfg.publicUrl }));
  });

  // The baseline a run's picture was compared with.
  ui.get('/runs/:uid/visual/baseline.png', async (req, reply) => {
    const run = await loadRun(req, param(req, 'uid'));
    const name = String((req.query as Input).name ?? '');
    const b = run
      ? (
          await db.query(
            'SELECT b.png FROM visual_results v JOIN visual_baselines b ON b.id = v.baseline_id WHERE v.run_uid = $1 AND v.name = $2',
            [run.uid, name],
          )
        ).rows[0]
      : undefined;
    if (!b) return reply.code(404).send('No baseline');
    return reply.type('image/png').header('cache-control', 'private, max-age=60').send(b.png);
  });

  // Use the picture of this run as the baseline from now on (the next runs on this agent are
  // compared with it).
  ui.post('/runs/:uid/visual/accept', async (req, reply) => {
    const run = await loadRun(req, param(req, 'uid'));
    if (!run) return reply.code(404).send('Run not found');
    const name = String((req.body as Input).name ?? '');
    const back = (m: string, err = false) =>
      reply.redirect(
        run.suite === 'browser' && run.check_id
          ? `/checks/${run.check_id}?agent=${encodeURIComponent(run.agent_id ?? '')}&run=${encodeURIComponent(run.uid)}&${err ? 'err' : 'ok'}=${encodeURIComponent(m)}#transaction`
          : `/runs/${run.uid}?${err ? 'err' : 'ok'}=${encodeURIComponent(m)}`,
      );
    const v = (
      await db.query('SELECT shot FROM visual_results WHERE run_uid = $1 AND name = $2', [
        run.uid,
        name,
      ])
    ).rows[0];
    if (!v?.shot) return back('That picture is not part of this run.', true);
    const opened = await evidenceFor(cfg).open(run.uid, v.shot);
    if (!opened)
      return back('The picture is no longer stored (the evidence may have been removed).', true);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of opened.body as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > MAX_SHOT_BYTES) return back('The picture is too large.', true);
      chunks.push(c);
    }
    const png = Buffer.concat(chunks);
    let w: number, h: number;
    try {
      ({ width: w, height: h } = decodePng(png));
    } catch {
      return back('The picture could not be read.', true);
    }
    const id = (
      await db.query(
        `INSERT INTO visual_baselines (org_id, check_id, agent_uuid, name, png, width, height, source_run, accepted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (check_id, agent_uuid, name) DO UPDATE SET png = EXCLUDED.png, width = EXCLUDED.width, height = EXCLUDED.height, source_run = EXCLUDED.source_run, accepted_by = EXCLUDED.accepted_by, created_at = now() RETURNING id`,
        [run.org_id, run.check_id, run.agent_uuid, name, png, w, h, run.uid, U(req).name],
      )
    ).rows[0].id;
    await db.query(
      `UPDATE visual_results SET baseline_id = $3, note = 'accepted as the new baseline' WHERE run_uid = $1 AND name = $2`,
      [run.uid, name, id],
    );
    return back(`Accepted. Runs from ${run.agent_id} are now compared with this picture.`);
  });
}
