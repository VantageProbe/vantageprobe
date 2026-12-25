import { recordChange, sendSoon, type Sender } from './alertoutbox';
import { mapLimit } from './coalesce';
import { asTeam, inTransaction, type Db } from './db';
import { ACTIVE_NOW } from './maintenance';
import { spanText } from './spantext';

/**
 * SLOs on top of run results. The SLI is the share of runs that passed (maintenance runs are left
 * out), over a rolling window.
 * The error budget is what the objective allows to fail: a 99.9% objective over 30 days allows 0.1%
 * of runs to fail.
 * Burn rate is how fast the budget is being used: 1 means exactly on budget, 14.4 means a 30-day
 * budget gone in 2 days.
 * Alerts use two window pairs from the Google SRE workbook ("Alerting on SLOs", multiwindow, multi-burn-rate), so a blip does not page but a real
 * burn does. Each pair is a long window and a short one a twelfth as long, and both must be over the burn rate:
 *   fast  burn >= 14.4 over the last hour AND the last 5 minutes   (2% of the budget in an hour)
 *   slow  burn >=  6   over the last 6 hours AND the last 30 minutes (5% of the budget in six hours)
 * A window needs at least 3 runs to count, so a short window is stretched to hold three runs of the slowest check in the objective's scope (a check that runs
 * every 5 minutes cannot say anything about the last 5 minutes). The book's third pair, 10% in three days as a ticket, is not an alert here.
 */
export const FAST = { long: 60, short: 5, burn: 14.4 };
export const SLOW = { long: 360, short: 30, burn: 6 };

/** The short window of a pair, in minutes: a twelfth of the long one, and long enough to hold MIN_RUNS runs of a check that runs every `intervalSeconds`. */
export const shortWindow = (
  pair: { long: number; short: number },
  intervalSeconds: number,
): number => Math.max(pair.short, Math.ceil((MIN_RUNS * intervalSeconds) / 60));
const MIN_RUNS = 3;

export interface Slo {
  id: string;
  org_id: string;
  name: string;
  check_id: string | null;
  group_name: string | null;
  tag: string | null;
  objective: number;
  window_days: number;
  channel_id: string | null;
  enabled: boolean;
}

export interface SloStatus {
  total: number;
  bad: number;
  sli: number | null;
  budget_total: number;
  budget_used_pct: number | null;
  budget_left_pct: number | null;
  /** The short windows in use, in minutes (see shortWindow). */
  windows: { fast: number; slow: number };
  burn: {
    fast_short: number | null;
    slow_short: number | null;
    h1: number | null;
    h6: number | null;
    window: number | null;
  };
  level: 'ok' | 'slow' | 'fast';
  state: 'no data' | 'healthy' | 'at risk' | 'breached';
}

const SCOPE = `r.org_id = $1 AND NOT r.maintenance AND NOT r.manual AND r.suite IS DISTINCT FROM 'agent-silent' AND ($2::uuid IS NULL OR r.check_id = $2) AND ($3::text IS NULL OR c.group_name = $3) AND ($4::text IS NULL OR $4 = ANY(c.tags))`;

async function counts(db: Db, s: Slo, minutes: number): Promise<{ total: number; bad: number }> {
  const r = (
    await db.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE r.status <> 'passed')::int AS bad
     FROM runs r JOIN checks c ON c.id = r.check_id WHERE ${SCOPE} AND r.ts > now() - make_interval(mins => $5)`,
      [s.org_id, s.check_id, s.group_name, s.tag, minutes],
    )
  ).rows[0];
  return r;
}

const burnOf = (c: { total: number; bad: number }, allowed: number): number | null =>
  c.total >= MIN_RUNS && allowed > 0 ? Math.round((c.bad / c.total / allowed) * 100) / 100 : null;

export async function sloStatus(db: Db, s: Slo): Promise<SloStatus> {
  const allowed = 1 - Number(s.objective) / 100;
  const slowest = (
    await db.query(
      `SELECT coalesce(max(c.interval_seconds), 60)::int AS iv FROM checks c WHERE c.org_id = $1 AND ($2::uuid IS NULL OR c.id = $2) AND ($3::text IS NULL OR c.group_name = $3) AND ($4::text IS NULL OR $4 = ANY(c.tags))`,
      [s.org_id, s.check_id, s.group_name, s.tag],
    )
  ).rows[0].iv as number;
  const windows = { fast: shortWindow(FAST, slowest), slow: shortWindow(SLOW, slowest) };
  const [w, fastShort, slowShort, h1, h6] = await Promise.all([
    counts(db, s, s.window_days * 1440),
    counts(db, s, windows.fast),
    counts(db, s, windows.slow),
    counts(db, s, FAST.long),
    counts(db, s, SLOW.long),
  ]);
  const sli = w.total ? Math.round(((100 * (w.total - w.bad)) / w.total) * 1000) / 1000 : null;
  const budget = w.total * allowed; // runs allowed to fail so far
  const used = w.total && budget > 0 ? Math.round(((100 * w.bad) / budget) * 10) / 10 : null;
  const burn = {
    fast_short: burnOf(fastShort, allowed),
    slow_short: burnOf(slowShort, allowed),
    h1: burnOf(h1, allowed),
    h6: burnOf(h6, allowed),
    window: burnOf(w, allowed),
  };
  const fast =
    burn.h1 !== null &&
    burn.fast_short !== null &&
    burn.h1 >= FAST.burn &&
    burn.fast_short >= FAST.burn;
  const slow =
    burn.h6 !== null &&
    burn.slow_short !== null &&
    burn.h6 >= SLOW.burn &&
    burn.slow_short >= SLOW.burn;
  const level = fast ? 'fast' : slow ? 'slow' : 'ok';
  const state = !w.total
    ? 'no data'
    : used !== null && used >= 100
      ? 'breached'
      : level !== 'ok' || (used !== null && used >= 75)
        ? 'at risk'
        : 'healthy';
  return {
    total: w.total,
    bad: w.bad,
    sli,
    budget_total: Math.round(budget * 100) / 100,
    budget_used_pct: used,
    budget_left_pct: used === null ? null : Math.max(0, Math.round((100 - used) * 10) / 10),
    windows,
    burn,
    level,
    state,
  };
}

export async function listSlos(
  db: Db,
  orgId: string,
): Promise<(Slo & { scope: string; channel_name: string | null })[]> {
  return (
    await db.query(
      `SELECT s.*, s.objective::float8 AS objective, COALESCE(c.name, CASE WHEN s.group_name IS NOT NULL THEN 'group ' || s.group_name WHEN s.tag IS NOT NULL THEN 'tag ' || s.tag ELSE 'all checks' END) AS scope, ch.name AS channel_name
     FROM slos s LEFT JOIN checks c ON c.id = s.check_id LEFT JOIN alert_channels ch ON ch.id = s.channel_id WHERE s.org_id = $1 ORDER BY s.name`,
      [orgId],
    )
  ).rows;
}

export class SloError extends Error {}

export async function createSlo(
  db: Db,
  orgId: string,
  b: Record<string, unknown>,
  actor: string,
): Promise<string> {
  const name = String(b.name ?? '')
    .trim()
    .slice(0, 80);
  const objective = Number(b.objective),
    days = Number(b.window_days);
  if (!name) throw new SloError('Give the objective a name.');
  if (!Number.isFinite(objective) || objective <= 0 || objective >= 100)
    throw new SloError('The objective is a percentage between 0 and 100, such as 99.9.');
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw new SloError('The window is 1 to 90 days.');
  const uuid = (v: unknown) => (/^[0-9a-f-]{36}$/i.test(String(v ?? '')) ? String(v) : null);
  const checkId = uuid(b.check_id),
    group = String(b.group_name ?? '').trim() || null,
    tag =
      String(b.tag ?? '')
        .trim()
        .toLowerCase() || null;
  if ([checkId, group, tag].filter(Boolean).length > 1)
    throw new SloError('Scope it to one check, one group or one tag, not several.');
  if (
    checkId &&
    !(await db.query('SELECT 1 FROM checks WHERE id = $1 AND org_id = $2', [checkId, orgId]))
      .rowCount
  )
    throw new SloError('Unknown check.');
  const channel = uuid(b.channel_id);
  if (
    channel &&
    !(
      await db.query('SELECT 1 FROM alert_channels WHERE id = $1 AND org_id = $2', [channel, orgId])
    ).rowCount
  )
    throw new SloError('Unknown channel.');
  try {
    return (
      await db.query(
        `INSERT INTO slos (org_id, name, check_id, group_name, tag, objective, window_days, channel_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [orgId, name, checkId, group, tag, objective, days, channel, actor],
      )
    ).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      throw new SloError(`There is already an objective called ${name}.`);
    throw e;
  }
}

export const deleteSlo = async (db: Db, orgId: string, id: string): Promise<boolean> =>
  ((await db.query('DELETE FROM slos WHERE id = $1 AND org_id = $2', [id, orgId])).rowCount ?? 0) >
  0;

/** Objectives looked at at the same time. */
const AT_ONCE = 4;

type Watched = Slo & {
  was: SloStatus['level'];
  /** Everything it covers is in planned maintenance. */
  planned: boolean;
};

/** Looks at every objective, and has people told when its budget starts to burn too fast, faster, or no longer. Returns how many times. */
export async function sloTick(s: Sender): Promise<number> {
  const { rows } = await s.db.query<Watched>(
    `SELECT s.*, s.objective::float8 AS objective, COALESCE(t.level, 'ok') AS was,
            NOT EXISTS (SELECT 1 FROM checks c
                         WHERE c.org_id = s.org_id AND c.enabled AND (s.check_id IS NULL OR c.id = s.check_id)
                           AND (s.group_name IS NULL OR c.group_name = s.group_name) AND (s.tag IS NULL OR s.tag = ANY(c.tags))
                           AND NOT EXISTS (SELECT 1 FROM maintenance_windows w
                                            WHERE w.org_id = c.org_id AND (w.check_id IS NULL OR w.check_id = c.id) AND w.agent_id IS NULL AND ${ACTIVE_NOW})) AS planned
       FROM slos s LEFT JOIN slo_state t ON t.slo_id = s.id WHERE s.enabled ORDER BY s.id`,
  );
  let changed = 0;
  await mapLimit(rows, AT_ONCE, async (slo) => {
    try {
      if (await asTeam(slo.org_id, () => watch(s, slo))) changed++;
    } catch (e) {
      console.error(`the objective ${slo.name} could not be looked at:`, (e as Error).message);
    }
  });
  return changed;
}

async function watch(s: Sender, slo: Watched): Promise<boolean> {
  const { db, cfg } = s;
  const st = await sloStatus(db, slo);
  if (st.level === slo.was || (st.level !== 'ok' && slo.planned)) return false;
  const lanes = await inTransaction(db, async (client) => {
    await client.query(
      `INSERT INTO slo_state (slo_id, level) VALUES ($1, 'ok') ON CONFLICT DO NOTHING`,
      [slo.id],
    );
    const old = await client.query<{ level: string; since: Date }>(
      'SELECT level, since FROM slo_state WHERE slo_id = $1 FOR UPDATE',
      [slo.id],
    );
    // only from the level it was compared with: another server may have seen the change as well
    if (old.rows[0].level !== slo.was) return null;
    const over = st.level === 'ok';
    const starts = slo.was === 'ok';
    const now = await client.query<{ since: Date }>(
      'UPDATE slo_state SET level = $2, since = CASE WHEN $3 THEN now() ELSE since END WHERE slo_id = $1 RETURNING since',
      [slo.id, st.level, starts || over],
    );
    const { since } = (starts ? now : old).rows[0]; // when it left "ok"
    const lasted = over ? spanText(Date.now() - since.getTime()) : '';
    const link = cfg.publicUrl ? `${cfg.publicUrl}/slos` : '';
    const [rate, period] =
      st.level === 'fast' ? [st.burn.h1, 'the last hour'] : [st.burn.h6, 'the last 6 hours'];
    const burn = over
      ? `the error budget no longer burns too fast. It lasted ${lasted}.`
      : `over ${period} the error budget burned ${rate} times as fast as it may.`;
    const left = `${st.budget_left_pct ?? '?'}% of the ${slo.window_days}-day budget is left (objective ${slo.objective}%).`;
    const label = over ? 'RESOLVED' : st.level === 'fast' ? 'FIRING' : 'WARNING';
    return recordChange(client, {
      org: slo.org_id,
      alert: `slo:${slo.id}`,
      since,
      channel: slo.channel_id,
      event: {
        state: over ? 'ok' : 'firing',
        rule: `SLO: ${slo.name}`,
        check: slo.check_id ? '' : slo.name,
        agent: '',
        message: `[${label}] SLO ${slo.name}: ${burn} ${left}${link && ` ${link}`}`,
        run: link || undefined,
        dedup: `slo:${slo.id}`,
        severity: st.level === 'fast' ? 'critical' : 'warning',
        fields: {
          condition: `the error budget of ${slo.objective}% over ${slo.window_days} days burns too fast`,
          since: since.toISOString(),
          lasted,
          alert_link: link,
        },
      },
    });
  });
  if (lanes) sendSoon(s, lanes);
  return lanes !== null;
}
