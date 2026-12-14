import fsp from 'node:fs/promises';
import type { Db } from './db';
import type { Config } from './config';
import type { EvidenceRun, EvidenceStore } from './evidence';
import { kindCounter } from './evidencekinds';

/**
 * What storage holds, kept day by day so the Storage page can show growth, forecast when a cap is reached and warn
 * before it is. Written by the hourly retention pass, which already lists the evidence.
 */

const GB = 1024 ** 3;

/** Which team each evidence folder belongs to (a folder is named after its run). Folders with no run row are orphans. */
export async function ownersOf(db: Db, uids: string[]): Promise<Map<string, string>> {
  const owner = new Map<string, string>();
  for (let i = 0; i < uids.length; i += 5000) {
    const { rows } = await db.query(`SELECT uid, org_id FROM runs WHERE uid = ANY($1)`, [
      uids.slice(i, i + 5000),
    ]);
    for (const r of rows) owner.set(r.uid as string, r.org_id as string);
  }
  return owner;
}

/** Removes each over-quota team's oldest evidence until it is back to 90% of its quota. */
export async function applyQuotas(
  db: Db,
  live: EvidenceRun[],
  owner: Map<string, string>,
  drop: (e: EvidenceRun) => Promise<void>,
): Promise<void> {
  const { rows } = await db.query(
    `SELECT id, evidence_quota_gb AS q FROM orgs WHERE evidence_quota_gb IS NOT NULL`,
  );
  for (const o of rows) {
    const quota = Number(o.q) * GB;
    const mine = live.filter((e) => owner.get(e.uid) === o.id);
    let total = mine.reduce((n, e) => n + e.bytes, 0);
    if (total <= quota) continue;
    for (const e of mine.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= quota * 0.9) break;
      await drop(e);
      total -= e.bytes;
    }
  }
}

/** Free and total bytes of the disk the evidence folder is on (null if it cannot be read). */
export async function diskOf(dir: string): Promise<{ free: number; total: number } | null> {
  try {
    const s = await fsp.statfs(dir);
    return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch {
    return null;
  }
}

/**
 * Writes today's numbers. `before` is every evidence folder as the pass found it, `after` what is left once the policy
 * has run, so a run whose evidence the policy just removed is not reported as lost.
 */
export async function takeSnapshot(
  db: Db,
  cfg: Config,
  before: EvidenceRun[],
  after: EvidenceRun[],
  owner: Map<string, string>,
  fs: boolean,
): Promise<void> {
  const perTeam = new Map<string, { bytes: number; runs: number }>();
  let orphanRuns = 0,
    orphanBytes = 0;
  for (const e of after) {
    const org = owner.get(e.uid);
    if (!org) {
      orphanRuns++;
      orphanBytes += e.bytes;
      continue;
    }
    const t = perTeam.get(org) ?? { bytes: 0, runs: 0 };
    t.bytes += e.bytes;
    t.runs++;
    perTeam.set(org, t);
  }
  // Runs that say they have a report, still inside the window they should have evidence for, but the store holds nothing
  // for them. The runs of the last ten minutes may still be uploading.
  // Where a cap or a quota removes the oldest evidence first, a run older than the oldest evidence still held may have been
  // trimmed on purpose, so only newer ones count.
  const had = new Set(before.map((e) => e.uid));
  const oldest = new Map<string, number>();
  for (const e of before) {
    const org = owner.get(e.uid);
    if (org) oldest.set(org, Math.min(oldest.get(org) ?? Infinity, e.mtime));
  }
  const quotaTeams = new Set(
    (await db.query(`SELECT id FROM orgs WHERE evidence_quota_gb IS NOT NULL`)).rows.map(
      (r) => r.id as string,
    ),
  );
  const { rows } = await db.query(
    `SELECT uid, org_id, ts FROM runs WHERE report_path IS NOT NULL AND ts < now() - interval '10 minutes'
       AND ((status <> 'passed' AND ts > now() - make_interval(days => $1)) OR ts > now() - make_interval(days => $2))
     ORDER BY ts DESC LIMIT 5000`,
    [cfg.artifactRetentionDays, cfg.artifactKeepPassedDays],
  );
  const missing = rows.filter((r) => {
    if (had.has(r.uid as string)) return false;
    if (cfg.artifactMaxGb > 0 || quotaTeams.has(r.org_id as string)) {
      const o = oldest.get(r.org_id as string);
      return o !== undefined && new Date(r.ts as Date).getTime() > o;
    }
    return true;
  }).length;
  const disk = fs ? await diskOf(cfg.artifactDir) : null;
  const dbBytes = Number(
    (await db.query(`SELECT pg_database_size(current_database()) AS b`)).rows[0].b,
  );
  await db.query(
    `INSERT INTO storage_site (day, evidence_bytes, evidence_runs, db_bytes, disk_free_bytes, disk_total_bytes, orphan_runs, orphan_bytes, missing_evidence, taken_at)
     VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (day) DO UPDATE SET evidence_bytes = EXCLUDED.evidence_bytes, evidence_runs = EXCLUDED.evidence_runs, db_bytes = EXCLUDED.db_bytes,
       disk_free_bytes = EXCLUDED.disk_free_bytes, disk_total_bytes = EXCLUDED.disk_total_bytes, orphan_runs = EXCLUDED.orphan_runs,
       orphan_bytes = EXCLUDED.orphan_bytes, missing_evidence = EXCLUDED.missing_evidence, taken_at = now()`,
    [
      after.reduce((n, e) => n + e.bytes, 0),
      after.length,
      dbBytes,
      disk?.free ?? null,
      disk?.total ?? null,
      orphanRuns,
      orphanBytes,
      missing,
    ],
  );
  await db.query(
    `DELETE FROM storage_usage WHERE day = (now() AT TIME ZONE 'UTC')::date AND NOT (org_id = ANY($1))`,
    [[...perTeam.keys()]],
  ); // a team whose evidence is all gone
  for (const [org, t] of perTeam)
    await db.query(
      `INSERT INTO storage_usage (org_id, day, evidence_bytes, evidence_runs) VALUES ($1, (now() AT TIME ZONE 'UTC')::date, $2, $3)
       ON CONFLICT (org_id, day) DO UPDATE SET evidence_bytes = EXCLUDED.evidence_bytes, evidence_runs = EXCLUDED.evidence_runs`,
      [org, t.bytes, t.runs],
    );
  await db.query(`DELETE FROM storage_usage WHERE day < now() - interval '400 days'`);
  await db.query(`DELETE FROM storage_site WHERE day < now() - interval '400 days'`);
}

/** Rewrites what the evidence is made of, by kind, when the numbers are over six hours old (listing every file is not free on a big store). */
export async function takeKinds(db: Db, store: EvidenceStore): Promise<void> {
  const last = (await db.query(`SELECT max(taken_at) AS t FROM storage_kinds`)).rows[0]
    ?.t as Date | null;
  if (last && Date.now() - new Date(last).getTime() < 6 * 3600_000) return;
  const c = kindCounter();
  await store.scanFiles((f) => c.add(f));
  await db.query('DELETE FROM storage_kinds');
  for (const t of c.totals())
    await db.query(
      `INSERT INTO storage_kinds (kind, bytes, files, dup_bytes) VALUES ($1, $2, $3, $4)`,
      [t.kind, t.bytes, t.files, t.dupBytes],
    );
}

/** Least-squares growth per day through (day, value) points; null with fewer than three points or no spread in time. */
export function growthPerDay(points: { day: number; value: number }[]): number | null {
  if (points.length < 3) return null;
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.day, 0) / n;
  const my = points.reduce((a, p) => a + p.value, 0) / n;
  let num = 0,
    den = 0;
  for (const p of points) {
    num += (p.day - mx) * (p.value - my);
    den += (p.day - mx) ** 2;
  }
  return den === 0 ? null : num / den;
}

export interface Facts {
  evidenceBytes: number | null;
  capBytes: number;
  evidencePerDay: number | null;
  daysToCap: number | null;
  disk: { free: number; total: number } | null;
  orphans: { runs: number; bytes: number } | null;
  missingEvidence: number | null;
  teams: { name: string; bytes: number; quotaGb: number | null }[];
}

const fmt = (n: number) =>
  n >= GB ? `${(n / GB).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`;

/** Plain sentences for what needs attention, most urgent first. Empty when storage is healthy. */
export function warningsFor(f: Facts): string[] {
  const out: string[] = [];
  if (f.disk && (f.disk.free < 0.1 * f.disk.total || f.disk.free < 5 * GB))
    out.push(
      `Only ${fmt(f.disk.free)} is free on the disk that holds evidence (${Math.round((100 * f.disk.free) / f.disk.total)}%). When it fills, uploads fail.`,
    );
  if (f.capBytes && f.evidenceBytes !== null && f.evidenceBytes >= 0.8 * f.capBytes)
    out.push(
      `Evidence is at ${Math.round((100 * f.evidenceBytes) / f.capBytes)}% of its ${fmt(f.capBytes)} cap (ARTIFACT_MAX_GB). ${f.evidenceBytes >= f.capBytes ? 'The oldest is being removed.' : 'The oldest goes first once it passes the cap.'}`,
    );
  else if (f.daysToCap !== null && f.daysToCap <= 14)
    out.push(
      `At the current growth (${fmt(f.evidencePerDay ?? 0)} a day), evidence reaches its cap in ${Math.max(1, Math.round(f.daysToCap))} day${Math.round(f.daysToCap) <= 1 ? '' : 's'}.`,
    );
  for (const t of f.teams)
    if (t.quotaGb && t.bytes >= 0.8 * t.quotaGb * GB)
      out.push(
        `${t.name} uses ${Math.round((100 * t.bytes) / (t.quotaGb * GB))}% of its ${t.quotaGb} GB evidence quota.${t.bytes >= t.quotaGb * GB ? ' Its oldest evidence is being removed.' : ''}`,
      );
  if (f.missingEvidence)
    out.push(
      `${f.missingEvidence} recent run${f.missingEvidence === 1 ? '' : 's'} should have a report but the evidence store has nothing for ${f.missingEvidence === 1 ? 'it' : 'them'}. Check that the store is the one the agents upload to, and that nothing deletes from it.`,
    );
  if (
    f.orphans &&
    f.orphans.runs > 0 &&
    f.orphans.bytes > 0.05 * (f.evidenceBytes ?? 0) &&
    f.orphans.bytes > 100 * 1024 ** 2
  )
    out.push(
      `${f.orphans.runs} evidence folder${f.orphans.runs === 1 ? '' : 's'} (${fmt(f.orphans.bytes)}) belong to no run. They are removed when they pass the passing-run retention.`,
    );
  return out;
}
