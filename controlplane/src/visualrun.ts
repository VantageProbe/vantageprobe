import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Db } from './db';
import { decodePng, MAX_PIXELS, type PngError, type Raster } from './png';
import { compareImages, DEFAULT_TOLERANCE_PCT } from './visual';

/** Most pictures kept as baselines per check and agent, and the largest picture file read. */
export const MAX_BASELINES = 25;
export const MAX_SHOT_BYTES = 8 * 1024 * 1024;

export interface VisualOutcome {
  name: string;
  status: 'new' | 'match' | 'diff' | 'size' | 'skipped';
  diffPct?: number;
  note?: string;
}
export interface VisualRun {
  outcomes: VisualOutcome[];
  failing: VisualOutcome[];
  failRun: boolean;
  manual: boolean;
}

/** A picture name that is safe as a file name and stable from one run to the next. */
export const shotName = (file: string) => path.basename(file).replace(/\.png$/i, '');
const safe = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'shot';

/** The pictures a test took (not the failure picture, the film frames or the report's copies of them). */
export async function findShots(
  dir: string,
): Promise<{ name: string; file: string; rel: string }[]> {
  const out: { name: string; file: string; rel: string }[] = [];
  const seen = new Set<string>();
  const walk = async (d: string) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'attachments' && e.name !== 'trace' && e.name !== 'data') await walk(f);
        continue;
      }
      if (!/\.png$/i.test(e.name) || e.name.startsWith('99-') || e.name.startsWith('film-'))
        continue;
      const name = shotName(e.name);
      if (seen.has(name)) continue; // the same name twice in a run: the first one counts
      seen.add(name);
      out.push({ name, file: f, rel: path.relative(dir, f).split(path.sep).join('/') });
    }
  };
  await walk(path.join(dir, 'test-results'));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Compares the screenshots of a run (already unpacked into `dir`) with the baselines of its check
 * and agent, records one result per picture and
 * writes a picture of the changes next to the run's evidence. The first picture under a name
 * becomes its baseline. Returns what to do about the run.
 */
export async function compareRunShots(db: Db, uid: string, dir: string): Promise<VisualRun | null> {
  const run = (
    await db.query(
      `SELECT r.check_id, r.org_id, r.ts, r.agent_uuid, r.manual, r.status, c.config FROM runs r JOIN checks c ON c.id = r.check_id WHERE r.uid = $1`,
      [uid],
    )
  ).rows[0];
  const cfg = (run?.config ?? {}) as Record<string, unknown>;
  if (!run || !cfg.visual) return null;
  const tolerance =
    Number.isFinite(Number(cfg.visual_tolerance)) && Number(cfg.visual_tolerance) >= 0
      ? Number(cfg.visual_tolerance)
      : DEFAULT_TOLERANCE_PCT;
  const outcomes: VisualOutcome[] = [];
  const have = new Map<string, { id: string; png: Buffer }>();
  for (const b of (
    await db.query(
      'SELECT id, name, png FROM visual_baselines WHERE check_id = $1 AND agent_uuid = $2',
      [run.check_id, run.agent_uuid],
    )
  ).rows)
    have.set(b.name, b);
  let kept = have.size;

  const record = async (
    o: VisualOutcome & {
      baselineId?: string | null;
      width?: number;
      height?: number;
      baseWidth?: number;
      baseHeight?: number;
      changedPx?: number;
      shot?: string;
      diff?: string;
    },
  ) => {
    outcomes.push({ name: o.name, status: o.status, diffPct: o.diffPct, note: o.note });
    await db.query(
      `INSERT INTO visual_results (run_uid, name, org_id, check_id, status, diff_pct, changed_px, width, height, base_width, base_height, tolerance, baseline_id, shot, diff, note, ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (run_uid, name, ts) DO UPDATE SET status = EXCLUDED.status, diff_pct = EXCLUDED.diff_pct, changed_px = EXCLUDED.changed_px, width = EXCLUDED.width, height = EXCLUDED.height,
         base_width = EXCLUDED.base_width, base_height = EXCLUDED.base_height, tolerance = EXCLUDED.tolerance, baseline_id = EXCLUDED.baseline_id, shot = EXCLUDED.shot, diff = EXCLUDED.diff, note = EXCLUDED.note`,
      [
        uid,
        o.name,
        run.org_id,
        run.check_id,
        o.status,
        o.diffPct ?? null,
        o.changedPx ?? null,
        o.width ?? null,
        o.height ?? null,
        o.baseWidth ?? null,
        o.baseHeight ?? null,
        tolerance,
        o.baselineId ?? null,
        o.shot ?? null,
        o.diff ?? null,
        o.note ?? null,
        run.ts,
      ],
    );
  };
  const adopt = async (name: string, png: Buffer, w: number, h: number, replace: boolean) => {
    const r = await db.query(
      `INSERT INTO visual_baselines (org_id, check_id, agent_uuid, name, png, width, height, source_run) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (check_id, agent_uuid, name) DO UPDATE SET png = EXCLUDED.png, width = EXCLUDED.width, height = EXCLUDED.height, source_run = EXCLUDED.source_run, created_at = now()
       RETURNING id`,
      [run.org_id, run.check_id, run.agent_uuid, name, png, w, h, uid],
    );
    if (!replace) kept++;
    return String(r.rows[0].id);
  };

  for (const s of await findShots(dir)) {
    const size = (await fsp.stat(s.file)).size;
    if (size > MAX_SHOT_BYTES) {
      await record({
        name: s.name,
        status: 'skipped',
        note: `the picture is ${Math.round(size / 1048576)} MB, over the ${MAX_SHOT_BYTES / 1048576} MB limit`,
        shot: s.rel,
      });
      continue;
    }
    const png = await fsp.readFile(s.file);
    let cur: Raster;
    try {
      cur = decodePng(png, MAX_PIXELS);
    } catch (e) {
      await record({ name: s.name, status: 'skipped', note: (e as PngError).message, shot: s.rel });
      continue;
    }
    const base = have.get(s.name);
    if (!base) {
      if (kept >= MAX_BASELINES) {
        await record({
          name: s.name,
          status: 'skipped',
          note: `a check keeps at most ${MAX_BASELINES} baseline pictures per agent`,
          shot: s.rel,
          width: cur.width,
          height: cur.height,
        });
        continue;
      }
      const id = await adopt(s.name, png, cur.width, cur.height, false);
      await record({
        name: s.name,
        status: 'new',
        note: 'first picture under this name: kept as the baseline',
        baselineId: id,
        shot: s.rel,
        width: cur.width,
        height: cur.height,
      });
      continue;
    }
    let baseRaster: Raster;
    try {
      baseRaster = decodePng(base.png, MAX_PIXELS);
    } catch {
      const id = await adopt(s.name, png, cur.width, cur.height, true); // a baseline that cannot be read is replaced rather than failing every run
      await record({
        name: s.name,
        status: 'new',
        note: 'the stored baseline could not be read and was replaced',
        baselineId: id,
        shot: s.rel,
        width: cur.width,
        height: cur.height,
      });
      continue;
    }
    const c = compareImages(baseRaster, cur, tolerance);
    let diff: string | undefined;
    if (c.diff) {
      const rel = `visual/${safe(s.name)}.diff.png`;
      await fsp.mkdir(path.join(dir, 'visual'), { recursive: true });
      await fsp.writeFile(path.join(dir, rel), c.diff);
      diff = rel;
    }
    await record({
      name: s.name,
      status: c.status,
      diffPct: c.diffPct,
      changedPx: c.changedPx,
      width: c.width,
      height: c.height,
      baseWidth: c.baseWidth,
      baseHeight: c.baseHeight,
      baselineId: base.id,
      shot: s.rel,
      diff,
      note:
        c.status === 'size'
          ? `the picture is ${c.width}×${c.height}, the baseline ${c.baseWidth}×${c.baseHeight}`
          : undefined,
    });
  }
  const failing = outcomes.filter((o) => o.status === 'diff' || o.status === 'size');
  return {
    outcomes,
    failing,
    failRun:
      failing.length > 0 && cfg.visual_fail !== false && !run.manual && run.status === 'passed',
    manual: !!run.manual,
  };
}

/** The sentence a run fails with. */
export function visualError(failing: VisualOutcome[]): string {
  const f = failing[0];
  const what =
    f.status === 'size'
      ? `changed size (${f.note?.replace('the picture is ', '').replace(', the baseline', ', baseline') ?? ''})`
      : `${f.diffPct}% of its pixels changed`;
  return failing.length === 1
    ? `Visual change in "${f.name}": ${what}`
    : `Visual change in ${failing.length} pictures, first "${f.name}": ${what}`;
}
