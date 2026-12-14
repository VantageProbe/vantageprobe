import type { Db } from './db';
import { secretRefs } from './secrets';
import { resolvePausedChecks } from './alerts';

/**
 * Check version history. Every change to a check's settings (form, API, pause or resume, restore)
 * becomes a numbered
 * version holding a full snapshot and what changed since the one before, so it can be compared,
 * restored or cloned.
 */
export interface Snapshot {
  name: string;
  slug: string;
  type: string;
  target: string;
  config: Record<string, unknown>;
  interval_seconds: number;
  timeout_seconds: number;
  enabled: boolean;
  all_agents: boolean;
  group_name: string | null;
  agent_ids: string[];
  sites: { site: string; every_agent: boolean }[];
  environment_id?: string | null;
  environment_name?: string | null;
  tags?: string[]; // absent in versions saved before environments existed
}
export interface Change {
  field: string;
  from: string;
  to: string;
}
export interface VersionRow {
  version: number;
  cause: string;
  created_by: string;
  created_at: string;
  changes: Change[];
  snapshot: Snapshot;
}

const LABEL: Record<string, string> = {
  name: 'Name',
  slug: 'Slug',
  type: 'Type',
  target: 'Target',
  interval_seconds: 'Interval (s)',
  timeout_seconds: 'Timeout (s)',
  enabled: 'Enabled',
  all_agents: 'Every agent',
  group_name: 'Group',
  tags: 'Tags',
  agent_ids: 'Agents',
  sites: 'Sites',
  environment: 'Environment',
};

const show = (v: unknown): string => {
  if (v === undefined || v === null || v === '') return '–';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 240 ? s.slice(0, 239) + '…' : s;
};

/** Field-by-field differences. Config is compared key by key; the *_text twins (what the form shows) stand in for assertions and steps. */
export function diffSnapshots(a: Snapshot, b: Snapshot): Change[] {
  const out: Change[] = [];
  const same = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  for (const k of [
    'name',
    'slug',
    'type',
    'target',
    'interval_seconds',
    'timeout_seconds',
    'enabled',
    'all_agents',
    'group_name',
  ] as const) {
    if (!same(a[k], b[k])) out.push({ field: LABEL[k], from: show(a[k]), to: show(b[k]) });
  }
  if (!same([...(a.tags ?? [])].sort(), [...(b.tags ?? [])].sort()))
    out.push({
      field: LABEL.tags,
      from: (a.tags ?? []).join(', ') || '–',
      to: (b.tags ?? []).join(', ') || '–',
    });
  if (!same(a.environment_name, b.environment_name))
    out.push({
      field: LABEL.environment,
      from: show(a.environment_name),
      to: show(b.environment_name),
    });
  if (!same([...a.agent_ids].sort(), [...b.agent_ids].sort()))
    out.push({
      field: LABEL.agent_ids,
      from: `${a.agent_ids.length} selected`,
      to: `${b.agent_ids.length} selected`,
    });
  const sites = (s: Snapshot['sites']) =>
    s.map((x) => `${x.site}${x.every_agent ? ' (every agent)' : ''}`).join(', ');
  if (!same(a.sites, b.sites))
    out.push({ field: LABEL.sites, from: sites(a.sites) || '–', to: sites(b.sites) || '–' });
  const ca = a.config ?? {},
    cb = b.config ?? {};
  for (const k of new Set([...Object.keys(ca), ...Object.keys(cb)])) {
    if ((k === 'assertions' || k === 'steps') && (`${k}_text` in ca || `${k}_text` in cb)) continue;
    if (!same(ca[k], cb[k]))
      out.push({
        field: k.endsWith('_text') ? k.replace(/_text$/, '') : k.replace(/_/g, ' '),
        from: show(ca[k]),
        to: show(cb[k]),
      });
  }
  return out;
}

export async function snapshotOf(db: Db, orgId: string, checkId: string): Promise<Snapshot | null> {
  const { rows } = await db.query(
    `SELECT c.name, c.slug, c.type, c.target, c.config, c.interval_seconds, c.timeout_seconds, c.enabled, c.all_agents, c.group_name, c.environment_id, c.tags,
            (SELECT e.name FROM environments e WHERE e.id = c.environment_id) AS environment_name,
            COALESCE((SELECT array_agg(ca.agent_id::text ORDER BY ca.agent_id) FROM check_agents ca WHERE ca.check_id = c.id), '{}') AS agent_ids,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('site', s.site, 'every_agent', s.every_agent) ORDER BY s.site) FROM check_sites s WHERE s.check_id = c.id), '[]'::jsonb) AS sites
     FROM checks c WHERE c.id = $1 AND c.org_id = $2`,
    [checkId, orgId],
  );
  return rows[0]
    ? {
        ...rows[0],
        config: rows[0].config ?? {},
        agent_ids: rows[0].agent_ids ?? [],
        sites: rows[0].sites ?? [],
      }
    : null;
}

/** Saves a new version if anything changed since the last one. Returns its number, or null when nothing did. */
export async function recordVersion(
  db: Db,
  orgId: string,
  checkId: string,
  actor: string,
  cause = 'edited',
): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = await snapshotOf(db, orgId, checkId);
    if (!snap) return null;
    // every change to a check comes through here, pauses included: a paused check's alerts close now rather than at the next sweep
    if (attempt === 0 && !snap.enabled) await resolvePausedChecks(db, orgId);
    const last = (
      await db.query(
        'SELECT version, snapshot FROM check_versions WHERE check_id = $1 ORDER BY version DESC LIMIT 1',
        [checkId],
      )
    ).rows[0];
    const changes = last ? diffSnapshots(last.snapshot, snap) : [];
    if (last && !changes.length) return null;
    let why = !last && cause === 'edited' ? 'created' : cause;
    if (last && cause === 'edited' && changes.length === 1 && changes[0].field === LABEL.enabled)
      why = snap.enabled ? 'resumed' : 'paused';
    try {
      await db.query(
        'INSERT INTO check_versions (org_id, check_id, version, snapshot, changes, cause, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [
          orgId,
          checkId,
          (last?.version ?? 0) + 1,
          JSON.stringify(snap),
          JSON.stringify(changes),
          why,
          actor.slice(0, 80),
        ],
      );
      return (last?.version ?? 0) + 1;
    } catch (e) {
      if ((e as { code?: string }).code !== '23505') throw e;
    } // two saves at once: take the next number
  }
  return null;
}

export const recordVersions = async (
  db: Db,
  orgId: string,
  ids: string[],
  actor: string,
  cause = 'edited',
) => {
  for (const id of ids) await recordVersion(db, orgId, id, actor, cause);
};

export async function listVersions(
  db: Db,
  orgId: string,
  checkId: string,
  limit = 100,
): Promise<VersionRow[]> {
  return (
    await db.query(
      'SELECT version, cause, created_by, created_at, changes, snapshot FROM check_versions WHERE check_id = $1 AND org_id = $2 ORDER BY version DESC LIMIT $3',
      [checkId, orgId, limit],
    )
  ).rows;
}

/** Puts a check back the way it was in `version`. Returns what could not be restored exactly, if anything. */
export async function restoreVersion(
  db: Db,
  orgId: string,
  checkId: string,
  version: number,
  actor: string,
): Promise<{ ok: boolean; notes: string[] }> {
  const v = (
    await db.query(
      'SELECT snapshot FROM check_versions WHERE check_id = $1 AND org_id = $2 AND version = $3',
      [checkId, orgId, version],
    )
  ).rows[0];
  if (!v) return { ok: false, notes: ['No such version.'] };
  const s: Snapshot = v.snapshot,
    notes: string[] = [];
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const clash = (
      await client.query('SELECT 1 FROM checks WHERE org_id = $1 AND slug = $2 AND id <> $3', [
        orgId,
        s.slug,
        checkId,
      ])
    ).rowCount;
    let slug = s.slug;
    if (clash) {
      slug = (await client.query('SELECT slug FROM checks WHERE id = $1', [checkId])).rows[0].slug;
      notes.push(
        `The slug "${s.slug}" is used by another check now, so the current slug was kept.`,
      );
    }
    let envId: string | null = null;
    if (s.environment_id) {
      envId =
        (
          await client.query('SELECT id FROM environments WHERE id = $1 AND org_id = $2', [
            s.environment_id,
            orgId,
          ])
        ).rows[0]?.id ?? null;
      if (!envId)
        notes.push(
          `The environment "${s.environment_name}" no longer exists, so the check uses the default values.`,
        );
    }
    await client.query(
      `UPDATE checks SET name=$3, slug=$4, type=$5, target=$6, config=$7, interval_seconds=$8, timeout_seconds=$9, enabled=$10, all_agents=$11, group_name=$12, environment_id=$13, tags=$14, updated_at=now()
                        WHERE id=$1 AND org_id=$2`,
      [
        checkId,
        orgId,
        s.name,
        slug,
        s.type,
        s.target,
        JSON.stringify(s.config),
        s.interval_seconds,
        s.timeout_seconds,
        s.enabled,
        s.all_agents,
        s.group_name,
        envId,
        s.tags ?? [],
      ],
    );
    await client.query('DELETE FROM check_agents WHERE check_id = $1', [checkId]);
    let kept = 0;
    for (const a of s.agent_ids)
      kept +=
        (
          await client.query(
            'INSERT INTO check_agents (check_id, agent_id) SELECT $1, id FROM agents WHERE id = $2 AND org_id = $3 ON CONFLICT DO NOTHING',
            [checkId, a, orgId],
          )
        ).rowCount ?? 0;
    if (kept < s.agent_ids.length) {
      const n = s.agent_ids.length - kept;
      notes.push(
        `${n} agent${n === 1 ? '' : 's'} from that version no longer exist${n === 1 ? 's' : ''}.`,
      );
    }
    await client.query('DELETE FROM check_sites WHERE check_id = $1', [checkId]);
    for (const st of s.sites)
      await client.query(
        'INSERT INTO check_sites (check_id, site, every_agent) VALUES ($1,$2,$3)',
        [checkId, st.site, st.every_agent],
      );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  const names = [...secretRefs(s.target, s.config)];
  if (names.length) {
    const have = new Set(
      (
        await db.query('SELECT name FROM secrets WHERE org_id = $1 AND name = ANY($2)', [
          orgId,
          names,
        ])
      ).rows.map((r) => r.name),
    );
    const gone = names.filter((n) => !have.has(n));
    if (gone.length)
      notes.push(
        `It uses secret${gone.length > 1 ? 's' : ''} ${gone.join(', ')}, which no longer exist${gone.length > 1 ? '' : 's'}: runs will fail until ${gone.length > 1 ? 'they are' : 'it is'} created again.`,
      );
  }
  await recordVersion(db, orgId, checkId, actor, `restored v${version}`);
  return { ok: true, notes };
}

/** A paused copy of a version as a new check, so nothing alerts twice until it has been looked at. */
/** Inserts a paused copy of a snapshot (named "<name> (copy)", with a free slug), including agents and sites. */
async function insertCopy(db: Db, orgId: string, s: Snapshot): Promise<string> {
  let slug = `${s.slug}-copy`;
  for (
    let i = 2;
    (await db.query('SELECT 1 FROM checks WHERE org_id = $1 AND slug = $2', [orgId, slug]))
      .rowCount;
    i++
  )
    slug = `${s.slug}-copy-${i}`;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const envId = s.environment_id
      ? ((
          await client.query('SELECT id FROM environments WHERE id = $1 AND org_id = $2', [
            s.environment_id,
            orgId,
          ])
        ).rows[0]?.id ?? null)
      : null;
    const id: string = (
      await client.query(
        `INSERT INTO checks (name, slug, type, target, config, interval_seconds, timeout_seconds, enabled, all_agents, group_name, org_id, environment_id, tags)
                              VALUES ($1,$2,$3,$4,$5,$6,$7,false,$8,$9,$10,$11,$12) RETURNING id`,
        [
          `${s.name} (copy)`,
          slug,
          s.type,
          s.target,
          JSON.stringify(s.config),
          s.interval_seconds,
          s.timeout_seconds,
          s.all_agents,
          s.group_name,
          orgId,
          envId,
          s.tags ?? [],
        ],
      )
    ).rows[0].id;
    for (const a of s.agent_ids)
      await client.query(
        'INSERT INTO check_agents (check_id, agent_id) SELECT $1, id FROM agents WHERE id = $2 AND org_id = $3 ON CONFLICT DO NOTHING',
        [id, a, orgId],
      );
    for (const st of s.sites)
      await client.query(
        'INSERT INTO check_sites (check_id, site, every_agent) VALUES ($1,$2,$3)',
        [id, st.site, st.every_agent],
      );
    await client.query('COMMIT');
    return id;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function cloneVersion(
  db: Db,
  orgId: string,
  checkId: string,
  version: number,
  actor: string,
): Promise<string | null> {
  const v = (
    await db.query(
      'SELECT snapshot FROM check_versions WHERE check_id = $1 AND org_id = $2 AND version = $3',
      [checkId, orgId, version],
    )
  ).rows[0];
  if (!v) return null;
  const id = await insertCopy(db, orgId, v.snapshot);
  await recordVersion(db, orgId, id, actor, `cloned from v${version}`);
  return id;
}

/** A paused copy of a check as it is now. */
export async function duplicateCheck(
  db: Db,
  orgId: string,
  checkId: string,
  actor: string,
): Promise<string | null> {
  const s = await snapshotOf(db, orgId, checkId);
  if (!s) return null;
  const id = await insertCopy(db, orgId, s);
  await recordVersion(db, orgId, id, actor, `duplicated from ${s.name}`);
  return id;
}

export async function changeEvents(
  db: Db,
  orgId: string,
  checkId: string,
  from: Date,
  to: Date,
): Promise<{ t: number; label: string }[]> {
  const rows = (
    await db.query(
      `SELECT version, cause, created_by, created_at, changes FROM check_versions WHERE check_id = $1 AND org_id = $2 AND created_at >= $3 AND created_at <= $4 AND cause <> 'baseline' ORDER BY created_at`,
      [checkId, orgId, from, to],
    )
  ).rows;
  return rows.map((r) => ({
    t: new Date(r.created_at).getTime(),
    label: `v${r.version} ${r.cause} by ${r.created_by}${
      (r.changes as Change[]).length
        ? `: ${(r.changes as Change[])
            .slice(0, 3)
            .map((c) => c.field.toLowerCase())
            .join(', ')}${(r.changes as Change[]).length > 3 ? '…' : ''}`
        : ''
    }`,
  }));
}
