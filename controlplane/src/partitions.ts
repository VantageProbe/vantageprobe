import type { Db } from './db';

/**
 * Tables partitioned by time (migrations 022 and 102). `partition_plan` in the database names each one and its unit: runs and
 * its detail tables by month, real-user and device tables by day. This keeps partitions ready ahead of time, and retention
 * drops whole partitions instead of deleting rows.
 */

/** A run's detail rows: partitioned like runs, on the run's ts, and dropped with the run's month. */
export const RUN_DETAIL_TABLES = [
  'run_steps',
  'page_perf',
  'hops',
  'run_requests',
  'visual_results',
] as const;

/** Creates the partitions for the recent past and the near future of every partitioned table. Idempotent. */
export async function ensurePartitions(db: Db): Promise<void> {
  await db.query(
    `SELECT vantageprobe_ensure_partition(p.parent, ((now() AT TIME ZONE 'UTC')::date + o * CASE p.unit WHEN 'month' THEN interval '1 month' ELSE interval '1 day' END)::date)
       FROM partition_plan p, generate_series(-1, 3) o
      WHERE p.unit = 'day' OR o <= 2`,
  );
}

/** @deprecated the name before the detail tables were partitioned too; same as {@link ensurePartitions}. */
export const ensureRunPartitions = ensurePartitions;

export interface Part {
  name: string;
  from: Date | null;
  to: Date | null;
  isDefault: boolean;
}

export async function listPartitions(db: Db, parent = 'runs'): Promise<Part[]> {
  const { rows } = await db.query(
    `SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = $1::regclass ORDER BY c.relname`,
    [parent],
  );
  return rows.map((r) => {
    const m = /FROM \('([^']+)'\) TO \('([^']+)'\)/.exec(r.bound as string);
    return {
      name: r.name as string,
      from: m ? new Date(m[1]) : null,
      to: m ? new Date(m[2]) : null,
      isDefault: /DEFAULT/.test(r.bound as string),
    };
  });
}

export const listRunPartitions = (db: Db): Promise<Part[]> => listPartitions(db, 'runs');

/**
 * Drops every partition of parent that ends on or before the cutoff. Returns how many rows went with them when count is
 * set (counting reads the partition, so only runs asks). A partition whose lock cannot be had in a few seconds (a long
 * report reading it) is left for the next pass instead of queueing every query behind the drop.
 */
/** How many partition drops were deferred because a lock could not be had in time (55P03). */
let skippedDrops = 0;
export const skippedPartitionDrops = () => skippedDrops;
export const _resetSkippedPartitionDrops = () => {
  skippedDrops = 0;
};

export async function dropOldPartitions(
  db: Db,
  parent: string,
  cutoff: Date,
  count = false,
): Promise<number> {
  let rows = 0;
  const name = new RegExp(`^${parent}_p\\d{6}(\\d{2})?$`);
  for (const p of await listPartitions(db, parent)) {
    if (p.isDefault || !p.to || p.to > cutoff || !name.test(p.name)) continue;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      const n = count
        ? (await client.query(`SELECT count(*)::int AS n FROM ${p.name}`)).rows[0].n
        : 0;
      await client.query('SELECT vantageprobe_drop_partition($1)', [p.name]); // a function with the owner's rights, so the runtime role needs no DDL
      await client.query('COMMIT');
      rows += n;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code !== '55P03') throw e; // lock_not_available: try again next pass
      skippedDrops++;
    } finally {
      client.release();
    }
  }
  return rows;
}

/** Drops whole months of runs and of their detail rows. Returns how many runs went. */
export async function dropOldRunPartitions(db: Db, cutoff: Date): Promise<number> {
  const runs = await dropOldPartitions(db, 'runs', cutoff, true);
  for (const t of RUN_DETAIL_TABLES) await dropOldPartitions(db, t, cutoff);
  return runs;
}

/**
 * Removes rows older than the cutoff that whole-partition drops cannot reach: the month the cutoff falls in, and anything
 * in the default partition. Runs and their detail rows are trimmed on the same ts, in slices on the leaf partition (a
 * ctid slice is only safe on a leaf), so no single statement is large and no detail row outlives its run by a month.
 * Returns how many runs went.
 */
export async function trimOldRunRows(db: Db, cutoff: Date, slice = 10000): Promise<number> {
  let runs = 0;
  for (const parent of ['runs', ...RUN_DETAIL_TABLES]) {
    for (const p of await listPartitions(db, parent)) {
      const straddles = p.isDefault || (p.from !== null && p.to !== null && p.from < cutoff);
      if (!straddles || !/^[a-z_][a-z0-9_]*$/.test(p.name)) continue;
      for (;;) {
        const r = await db.query(
          `DELETE FROM ${p.name} WHERE ctid IN (SELECT ctid FROM ${p.name} WHERE ts < $1 LIMIT ${Math.max(1, Math.floor(slice))})`,
          [cutoff],
        );
        if (parent === 'runs') runs += r.rowCount ?? 0;
        if ((r.rowCount ?? 0) < slice) break;
      }
    }
  }
  return runs;
}
