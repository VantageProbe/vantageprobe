import type { Db } from './db';
import type { Config } from './config';
import type { Mailer } from './mailer';
import { deliver, type ChannelKind } from './notify';
import type { FetchLike } from './alerts';
import { activeWindow } from './maintenance';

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

/** After a run: re-evaluate the objectives that cover its check and notify when the burn level changes. */
export async function evaluateSlos(
  db: Db,
  cfg: Config,
  checkId: string,
  fetchFn: FetchLike,
  mail?: Mailer,
): Promise<number> {
  const slos = (
    await db.query<
      Slo & {
        channel_kind: ChannelKind | null;
        channel_url: string | null;
        channel_sign: string | null;
      }
    >(
      `SELECT s.*, s.objective::float8 AS objective, ch.kind AS channel_kind, ch.url AS channel_url, ch.sign_secret AS channel_sign
     FROM slos s JOIN checks c ON c.id = $1 AND c.org_id = s.org_id LEFT JOIN alert_channels ch ON ch.id = s.channel_id AND ch.enabled
     WHERE s.enabled AND (s.check_id IS NULL OR s.check_id = c.id) AND (s.group_name IS NULL OR s.group_name = c.group_name) AND (s.tag IS NULL OR s.tag = ANY(c.tags))`,
      [checkId],
    )
  ).rows;
  let changed = 0;
  for (const s of slos) {
    const st = await sloStatus(db, s);
    const prev =
      (await db.query('SELECT level FROM slo_state WHERE slo_id = $1', [s.id])).rows[0]?.level ??
      'ok';
    if (st.level === prev) continue;
    if (st.level !== 'ok' && (await activeWindow(db, checkId, null))) continue;
    await db.query(
      `INSERT INTO slo_state (slo_id, level) VALUES ($1,$2) ON CONFLICT (slo_id) DO UPDATE SET level = $2, since = now()`,
      [s.id, st.level],
    );
    const recovered = st.level === 'ok';
    const label = recovered ? 'RESOLVED' : st.level === 'fast' ? 'FIRING' : 'WARNING';
    const burn =
      st.level === 'fast'
        ? `${st.burn.h1}x over the last hour`
        : st.level === 'slow'
          ? `${st.burn.h6}x over the last 6 hours`
          : 'back under the threshold';
    const message = `[${label}] SLO ${s.name}: error budget burning ${burn} (${st.budget_left_pct ?? '?'}% of the ${s.window_days}-day budget left, objective ${s.objective}%)${cfg.publicUrl ? ` ${cfg.publicUrl}/slos` : ''}`;
    let delivered: boolean | null = null,
      error: string | null = null;
    if (s.channel_url && s.channel_kind) {
      const r = await deliver(
        db,
        cfg,
        fetchFn,
        mail,
        { kind: s.channel_kind, url: s.channel_url, sign_secret: s.channel_sign, org_id: s.org_id },
        {
          state: recovered ? 'ok' : 'firing',
          rule: `SLO: ${s.name}`,
          check: s.check_id ? '' : s.name,
          agent: '',
          message,
          run: cfg.publicUrl ? `${cfg.publicUrl}/slos` : undefined,
          dedup: `slo:${s.id}`,
          severity: st.level === 'fast' ? 'critical' : 'warning',
        },
      );
      delivered = r.delivered;
      error = r.error;
    }
    await db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, delivery_error, org_id) VALUES ($1,$2,'',$3,$4,$5,$6,$7)`,
      [`SLO: ${s.name}`, '', recovered ? 'ok' : 'firing', message, delivered, error, s.org_id],
    );
    changed++;
  }
  return changed;
}
