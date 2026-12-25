import { mapLimit } from './coalesce';
import type { Config } from './config';
import type { Db } from './db';

/** What is normal for a check on one agent. */
export interface Baseline {
  median: number;
  /** The median absolute deviation: how far a run usually is from the median. */
  mad: number;
  n: number;
  basis: 'this hour of the week' | 'the last 14 days';
}

/** A check on one agent. */
export interface Pair {
  checkId: string;
  agentId: string;
}
export const pairKey = (p: Pair): string => `${p.checkId}/${p.agentId}`;

/** The slowest a run can be before it is unusual: k robust standard deviations above the median, and also clearly (30% and 50 ms) above it. */
export const anomalyLimit = (b: Baseline, k: number): number =>
  Math.max(b.median + k * 1.4826 * b.mad, b.median * 1.3, b.median + 50);

/**
 * The median passing duration and the median absolute deviation over the last 14 days, using the same hour of the week when there is enough
 * history for it (traffic and load follow the working week), otherwise all of it. The most recent hour is left out, so a slowdown does not
 * become the norm. Null until there are 30 runs to learn from.
 */
export async function baselineFor(
  db: Pick<Db, 'query'>,
  checkId: string,
  agentId: string,
): Promise<Baseline | null> {
  for (const [basis, hourOfWeek] of [
    ['this hour of the week', true],
    ['the last 14 days', false],
  ] as const) {
    const where = `check_id = $1 AND agent_uuid = $2 AND status = 'passed' AND NOT maintenance AND NOT manual AND duration_ms IS NOT NULL AND ts > now() - interval '14 days' AND ts < now() - interval '1 hour'
      ${hourOfWeek ? `AND extract(isodow FROM ts AT TIME ZONE 'UTC') = extract(isodow FROM now() AT TIME ZONE 'UTC') AND extract(hour FROM ts AT TIME ZONE 'UTC') = extract(hour FROM now() AT TIME ZONE 'UTC')` : ''}`;
    const m = (
      await db.query(
        `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS med, count(*)::int AS n FROM runs WHERE ${where}`,
        [checkId, agentId],
      )
    ).rows[0];
    if (!m || m.n < (hourOfWeek ? 20 : 30) || m.med === null) continue;
    const mad = (
      await db.query(
        `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(duration_ms - $3)) AS mad FROM runs WHERE ${where}`,
        [checkId, agentId, m.med],
      )
    ).rows[0].mad;
    return { median: Number(m.med), mad: Number(mad ?? 0), n: m.n, basis };
  }
  return null;
}

/** Baselines worked out before, by check and agent. The oldest go first when there are too many. */
const known = new Map<string, { at: number; value: Baseline | null }>();
const KNOWN_MAX = 50_000;
/** Baselines worked out at the same time, for one caller. */
const AT_ONCE = 4;

/**
 * The baselines of many checks on their agents, each reused for `cfg.baselineCacheSeconds`: every result of a check with a "slower than usual"
 * rule asks for one, and a figure built from two weeks of history (leaving out the last hour) does not change in five minutes.
 */
export async function baselinesOf(
  db: Pick<Db, 'query'>,
  cfg: Pick<Config, 'baselineCacheSeconds'>,
  pairs: Iterable<Pair>,
): Promise<Map<string, Baseline | null>> {
  const ttl = cfg.baselineCacheSeconds * 1000;
  const out = new Map<string, Baseline | null>();
  const missing = new Map<string, Pair>();
  for (const p of pairs) {
    const key = pairKey(p);
    const hit = known.get(key);
    if (hit && Date.now() - hit.at < ttl) out.set(key, hit.value);
    else missing.set(key, p);
  }
  await mapLimit([...missing], AT_ONCE, async ([key, p]) => {
    const value = await baselineFor(db, p.checkId, p.agentId);
    out.set(key, value);
    if (!ttl) return;
    known.delete(key); // added again, it is the newest
    known.set(key, { at: Date.now(), value });
    if (known.size > KNOWN_MAX) known.delete(known.keys().next().value!);
  });
  return out;
}
