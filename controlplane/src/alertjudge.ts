import { alertKey, announce, holdRules, type AlertKey, type EventDetail } from './alertevents';
import type { Sender } from './alertoutbox';
import {
  covers,
  inARow,
  isMetric,
  LATE,
  lateNumber,
  meets,
  perCheck,
  readingOf,
  RUNS,
  SILENT_SUITE,
  type Late,
  type Latest,
  type Quorum,
  type Rule,
} from './alertrules';
import { tellSoon } from './alerttell';
import { baselinesOf, pairKey, type Baseline, type Pair } from './baselines';
import { cut } from './bulk';
import { Coalescer } from './coalesce';
import { asTeam, inTransaction, type Db } from './db';
import { aboutTheseRows, inTheWay } from './dberrors';
import { inWindow, windowsBetween, type MaintenanceWindow } from './maintenance';
import { AWAITS_PATH } from './pathwait';
import { systemAgent } from './systemagent';

/**
 * Looks at the alert rules for the results that have come in, and starts and ends alerts. Results that arrive together are judged together:
 * the rules, the checks and the alerts that are firing are read once for all of them, and only a rule whose answer a result can change reads
 * the runs. With nothing wrong that is three statements, however many results there are.
 *
 * An alert starts when the newest results meet its rule as many times in a row as it asks for, and ends when the newest one does not meet it
 * any more. Two servers can judge two results of one check at the same moment. What decides is always the newest stored result, read after
 * the alert's state, and after a change it is read again: so whichever of them writes last has seen what the other one saw.
 *
 * The change and the event that says so are written in one transaction. Telling people starts from that event (alerttell.ts) and goes on by
 * itself: a slow receiver never holds up a result.
 */
/** A check on an agent that has a new result. */
export interface Subject extends Pair {
  /** What the result says, when the caller has it at hand: rules it cannot set off are then passed over without reading anything. */
  latest?: Latest;
}

/** Most results judged in one go. */
const MAX_SUBJECTS = 500;
/** How long the oldest waiting result may have waited before new ones are turned away (they are looked at later, see pendingeval.ts). */
const MAX_WAIT_MS = 10_000;
/** How often one round looks again after a change of its own. */
const MAX_LOOKS = 5;

type Item = { deps: Sender; subject: Subject };
const judges = new WeakMap<Db, Coalescer<Item, boolean>>();

function judgeOf({ db, cfg }: Sender): Coalescer<Item, boolean> {
  let j = judges.get(db);
  if (!j) {
    const round = async (org: string, items: Item[]): Promise<boolean[]> => {
      const missed = await asTeam(org, () =>
        judgeAll(
          items[0].deps,
          org,
          items.map((i) => i.subject),
        ),
      );
      return items.map((i) => !missed.has(i.subject));
    };
    j = new Coalescer(round, {
      perKey: 1,
      overall: Math.max(2, Math.floor(cfg.dbPoolMax * 0.3)), // the rest of the connections are for pages, results and leases
      maxItems: MAX_SUBJECTS,
      maxWaitMs: MAX_WAIT_MS,
    });
    judges.set(db, j);
  }
  return j;
}

/** Judges results that have been stored, together with others of the team that arrive meanwhile. Answers with those it could not look at. */
export async function judge<T extends Subject>(
  deps: Sender,
  org: string,
  subjects: T[],
): Promise<Set<T>> {
  const j = judgeOf(deps);
  const missed = new Set<T>();
  await Promise.all(
    subjects.map(async (subject) => {
      const done = await j.add(org, { deps, subject }).catch(() => false);
      if (!done) missed.add(subject);
    }),
  );
  return missed;
}

/** Judges them in one go when that works. A check that makes it fail must not keep the others from being looked at: the batch is halved. */
async function judgeAll(
  deps: Sender,
  org: string,
  subjects: Subject[],
  again = true,
): Promise<Set<Subject>> {
  try {
    await judgeTogether(deps, org, subjects);
    return new Set();
  } catch (e) {
    if (inTheWay(e) && again) return judgeAll(deps, org, subjects, false);
    const checks = [...new Set(subjects.map((s) => s.checkId))];
    if (checks.length > 1 && aboutTheseRows(e)) {
      const half = new Set(checks.slice(0, checks.length >> 1));
      return new Set([
        ...(await judgeAll(
          deps,
          org,
          subjects.filter((s) => half.has(s.checkId)),
        )),
        ...(await judgeAll(
          deps,
          org,
          subjects.filter((s) => !half.has(s.checkId)),
        )),
      ]);
    }
    console.error(
      `the alert rules of ${checks.length === 1 ? `check ${checks[0]}` : `${checks.length} checks`} could not be looked at:`,
      (e as Error).message,
    );
    return new Set(subjects);
  }
}

interface Check {
  id: string;
  slug: string;
  name: string;
  type: string;
  tags: string[];
}

/** One rule on one check. */
interface Question {
  rule: Rule;
  check: Check;
  /** The agent the alert would be about, or null when it is about the check as a whole. */
  agentId: string | null;
  /** The alert that is firing for it now: since when (to the microsecond), and the agent its state is kept under. */
  firing: { since: string; agentId: string } | null;
}

async function judgeTogether(deps: Sender, org: string, subjects: Subject[]): Promise<void> {
  const { db, cfg } = deps;
  const ids = [...new Set(subjects.map((s) => s.checkId))];
  const rules = await rulesFor(db, org, ids);
  if (!rules.length) return;
  const checks = await checksOf(db, org, ids);
  const baselines = new Baselines(db, cfg);
  let questions = await undecided(
    questionsOf(rules, checks, subjects, await firingOn(db, ids)),
    subjects,
    baselines,
  );
  for (let i = 0; questions.length && i < MAX_LOOKS; i++) {
    const changes = (await look(db, org, questions, baselines)).filter(
      (a) => a.on !== !!a.q.firing,
    );
    if (!changes.length || !(await write(db, org, changes))) return;
    tellSoon(deps, org);
    const changed = changes.map((c) => c.q);
    const now = await firingOn(db, [...new Set(changed.map((q) => q.check.id))]);
    questions = changed.map((q) => ({ ...q, firing: now(q) }));
  }
}

/** The team's rules that can say something about these checks. */
const rulesFor = async (db: Db, org: string, checkIds: string[]): Promise<Rule[]> =>
  (
    await db.query<Rule>(
      `SELECT id, name, kind, threshold, consecutive, min_agents, error_contains, check_id, tag, check_type
         FROM alert_rules WHERE org_id = $1 AND enabled AND (check_id IS NULL OR check_id = ANY($2::uuid[]))`,
      [org, checkIds],
    )
  ).rows;

const checksOf = async (db: Db, org: string, ids: string[]): Promise<Check[]> =>
  (
    await db.query<Check>(
      'SELECT id, slug, name, type, tags FROM checks WHERE org_id = $1 AND enabled AND id = ANY($2::uuid[])',
      [org, ids],
    )
  ).rows;

/** Reads which alerts are firing on these checks, and returns how to find the one a question is about. */
async function firingOn(
  db: Db,
  checkIds: string[],
): Promise<(q: Pick<Question, 'rule' | 'check' | 'agentId'>) => Question['firing']> {
  const { rows } = await db.query<{
    rule_id: string;
    check_id: string;
    agent_id: string;
    hidden: boolean;
    since: string;
  }>(
    `SELECT s.rule_id, s.check_id, s.agent_id, a.system AS hidden, to_json(s.since)#>>'{}' AS since
       FROM alert_state s JOIN agents a ON a.id = s.agent_id
      WHERE s.state = 'firing' AND s.check_id = ANY($1::uuid[])`,
    [checkIds],
  );
  const found = new Map<string, Question['firing']>();
  for (const r of rows) {
    const f = { since: r.since, agentId: r.agent_id };
    found.set(`${r.rule_id}/${r.check_id}/${r.agent_id}`, f);
    if (r.hidden) found.set(`${r.rule_id}/${r.check_id}/`, f); // the alert of the check as a whole
  }
  return (q) => found.get(`${q.rule.id}/${q.check.id}/${q.agentId ?? ''}`) ?? null;
}

/** Every rule on every check it watches: once for the check, or once for each of its agents that has a result. */
function questionsOf(
  rules: Rule[],
  checks: Check[],
  subjects: Subject[],
  firing: Awaited<ReturnType<typeof firingOn>>,
): Question[] {
  const agents = new Map<string, Set<string>>();
  for (const s of subjects)
    agents.set(s.checkId, (agents.get(s.checkId) ?? new Set()).add(s.agentId));
  return checks.flatMap((check) =>
    rules
      .filter((rule) => covers(rule, check))
      .flatMap((rule) =>
        (perCheck(rule) ? [null] : [...agents.get(check.id)!]).map((agentId) => ({
          rule,
          check,
          agentId,
          firing: firing({ rule, check, agentId }),
        })),
      ),
  );
}

/** The baselines one round asks for: each is worked out once. */
class Baselines {
  private readonly have = new Map<string, Baseline | null>();
  constructor(
    private readonly db: Db,
    private readonly cfg: Sender['cfg'],
  ) {}

  async load(pairs: Pair[]): Promise<void> {
    const missing = pairs.filter((p) => !this.have.has(pairKey(p)));
    if (!missing.length) return;
    for (const [k, b] of await baselinesOf(this.db, this.cfg, missing)) this.have.set(k, b);
  }

  of(p: Pair): Baseline | null {
    return this.have.get(pairKey(p)) ?? null;
  }
}

/**
 * The questions these results can change the answer to: those whose alert is firing, and those where one of the results meets the condition
 * by itself. A result that does not cannot start an alert.
 */
async function undecided(
  questions: Question[],
  subjects: Subject[],
  baselines: Baselines,
): Promise<Question[]> {
  const byCheck = new Map<string, Subject[]>();
  for (const s of subjects) byCheck.set(s.checkId, [...(byCheck.get(s.checkId) ?? []), s]);
  const about = (q: Question) =>
    byCheck.get(q.check.id)!.filter((s) => q.agentId === null || s.agentId === q.agentId);
  const quiet = questions.filter((q) => !q.firing);
  await baselines.load(
    quiet
      .filter((q) => q.rule.kind === 'duration_anomaly')
      .flatMap((q) => about(q).filter((s) => s.latest?.status === 'passed')),
  );
  return questions.filter(
    (q) => q.firing || about(q).some((s) => !s.latest || meets(q.rule, s.latest, baselines.of(s))),
  );
}

/** A result as it was stored, and whose it is. */
interface Seen extends Latest {
  uid: string;
  ts: Date;
  agentId: string;
  agentName: string;
}

/** What each agent last reported for a check. */
interface Reporting extends Seen {
  /** The team's hidden agent: a heartbeat's results, or the note that nobody is reporting. */
  hidden: boolean;
  /** Recent enough to count: within three intervals of the check, or a quarter of an hour. */
  fresh: boolean;
  /** It is still waiting for its pictures to be compared, so it does not count yet. */
  held: boolean;
  /** Its network path is still to come, so it says nothing yet to the rules about that. */
  pathless: boolean;
}

async function reportingOn(db: Db, checkIds: string[]): Promise<Map<string, Reporting[]>> {
  const { rows } = await db.query<Reporting & { check_id: string }>(
    `SELECT l.check_id, l.uid, l.ts, l.agent_uuid AS "agentId", l.agent_name AS "agentName", l.status, l.duration_ms, l.dest_loss_pct, l.error,
            a.system AS hidden, l.ts > now() - make_interval(secs => GREATEST(900, 3 * c.interval_seconds)) AS fresh,
            EXISTS (SELECT 1 FROM pending_evals p WHERE p.uid = l.uid AND p.held) AS held, l.path_pending IS TRUE AS pathless
       FROM run_latest l JOIN checks c ON c.id = l.check_id JOIN agents a ON a.id = l.agent_uuid
      WHERE l.check_id = ANY($1::uuid[])`,
    [checkIds],
  );
  const out = new Map<string, Reporting[]>();
  for (const { check_id, ...r } of rows) out.set(check_id, [...(out.get(check_id) ?? []), r]);
  return out;
}

/** Which results of a check on an agent to read: the newest n, and whether with the numbers they carry. */
interface Want extends Pair {
  n: number;
  data: boolean;
  /** The number they are read for can come after them: results that still wait for it are passed over. */
  late: Late | null;
}
const wantKey = (w: Pair & { late: Late | null }): string => `${pairKey(w)} ${w.late ?? ''}`;

/** SQL: is the row `r` of runs still waiting for the number that `w` reads it for? */
const WAITS = `(${AWAITS_PATH} AND CASE w.late ${Object.entries(LATE)
  .map(([number, missing]) => `WHEN '${number}' THEN ${missing}`)
  .join(' ')} ELSE false END)`;

/** The newest results of many checks on their agents. On-demand runs, notes about silence and runs that wait for their pictures do not count. */
async function newestResults(db: Db, wants: Want[]): Promise<Map<string, Seen[]>> {
  if (!wants.length) return new Map();
  const { rows } = await db.query<Seen & { i: string }>(
    `SELECT w.i, x.uid, x.ts, x.agent_id AS "agentName", x.status, x.duration_ms, x.dest_loss_pct, x.error, x.data
       FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::bool[], $5::text[]) WITH ORDINALITY AS w(check_id, agent_id, n, with_data, late, i)
      CROSS JOIN LATERAL (
        SELECT r.uid, r.ts, r.agent_id, r.status, r.duration_ms, r.dest_loss_pct, r.error, CASE WHEN w.with_data THEN r.extra->'data' END AS data
          FROM runs r
         WHERE r.check_id = w.check_id AND r.agent_uuid = w.agent_id AND NOT r.manual AND r.suite IS DISTINCT FROM $6
           AND NOT EXISTS (SELECT 1 FROM pending_evals p WHERE p.uid = r.uid AND p.held) AND NOT ${WAITS}
         ORDER BY r.ts DESC, r.uid DESC LIMIT w.n
      ) x
      ORDER BY w.i, x.ts DESC, x.uid DESC`,
    [
      wants.map((w) => w.checkId),
      wants.map((w) => w.agentId),
      wants.map((w) => w.n),
      wants.map((w) => w.data),
      wants.map((w) => w.late),
      SILENT_SUITE,
    ],
  );
  const out = new Map<string, Seen[]>(wants.map((w) => [wantKey(w), []]));
  for (const { i, ...r } of rows) {
    const w = wants[Number(i) - 1];
    out.get(wantKey(w))!.push({ ...r, agentId: w.agentId });
  }
  return out;
}

/** What the stored results say about a question. */
export interface Sight {
  /** The problem is there (for an alert that is firing: still). */
  on: boolean;
  /** The newest result that shows it, or shows that it is over. Null when there is none: every location has gone silent. */
  run: Seen | null;
  baseline: Baseline | null;
  quorum: Quorum | null;
}
interface Answer extends Sight {
  q: Question;
}

const newestOf = <T extends { ts: Date }>(rows: T[]): T | null =>
  rows.reduce<T | null>((a, b) => (a && a.ts >= b.ts ? a : b), null);

/** Looks up what is stored now for each question. One that has no results at all to go by is left out. */
async function look(
  db: Db,
  org: string,
  questions: Question[],
  baselines: Baselines,
): Promise<Answer[]> {
  const whole = [...new Set(questions.filter((q) => q.agentId === null).map((q) => q.check.id))];
  const reporting = whole.length ? await reportingOn(db, whole) : new Map<string, Reporting[]>();
  /** The agents a quorum counts. */
  const counted = (q: Question) =>
    (reporting.get(q.check.id) ?? []).filter((r) => r.fresh && !r.hidden);
  const pair = (q: Question, agentId: string): Pair => ({ checkId: q.check.id, agentId });

  await baselines.load(
    questions
      .filter((q) => q.rule.kind === 'duration_anomaly')
      .flatMap((q) =>
        (q.agentId === null ? counted(q).map((r) => r.agentId) : [q.agentId]).map((a) =>
          pair(q, a),
        ),
      ),
  );

  // How many results of which agent: as many as a rule asks for to start, the newest one to tell whether it goes on. What an agent last
  // reported is known already when the question is about the whole check.
  const wants = new Map<string, Want>();
  const of = (q: Question, agentId: string) => ({
    ...pair(q, agentId),
    late: lateNumber(q.rule.kind),
  });
  const want = (q: Question, agentId: string) => {
    const w = of(q, agentId);
    const had = wants.get(wantKey(w));
    wants.set(wantKey(w), {
      ...w,
      n: Math.max(q.firing ? 1 : q.rule.consecutive, had?.n ?? 0),
      data: isMetric(q.rule.kind) || (had?.data ?? false),
    });
  };
  for (const q of questions) {
    const { rule, firing } = q;
    if (q.agentId !== null) want(q, q.agentId);
    else if (rule.kind !== 'no_data')
      for (const r of counted(q)) {
        const more = () =>
          !firing && rule.consecutive > 1 && meets(rule, r, baselines.of(pair(q, r.agentId)));
        const unsaid = r.held || (r.pathless && lateNumber(rule.kind) !== null);
        if (isMetric(rule.kind) || unsaid || more()) want(q, r.agentId);
      }
  }
  const results = await newestResults(db, [...wants.values()]);

  const see = (q: Question, windows: MaintenanceWindow[], now: Date): Sight | null => {
    const planned = (agentId: string | null) =>
      !q.firing && inWindow(windows, q.check.id, agentId, now);
    if (q.rule.kind === 'no_data') {
      // silence is a fact about the check: the newest thing anyone said about it is the note that nobody reports
      const last = newestOf(reporting.get(q.check.id) ?? []);
      if (!last) return null;
      const silent = last.hidden && q.check.type !== 'heartbeat';
      return {
        on: silent && !planned(null),
        run: { ...last, suite: silent ? SILENT_SUITE : null },
        baseline: null,
        quorum: null,
      };
    }
    if (q.agentId !== null) {
      const rows = results.get(wantKey(of(q, q.agentId))) ?? [];
      if (!rows.length) return null;
      const baseline = baselines.of(pair(q, q.agentId));
      const on = q.firing
        ? meets(q.rule, rows[0], baseline)
        : inARow(q.rule, rows, baseline) && !planned(q.agentId);
      return { on, run: rows[0], baseline, quorum: null };
    }
    // A quorum counts the agents that see the problem now. Agents in a maintenance window do not help to start an alert. It ends when too few
    // see it and at least one says it is fine: agents that have fallen silent say nothing.
    const agents = counted(q)
      .map((r) => {
        const rows = results.get(wantKey(of(q, r.agentId))) ?? (r.held ? [] : [r]);
        const baseline = baselines.of(pair(q, r.agentId));
        return { rows, baseline, name: r.agentName, agentId: r.agentId };
      })
      .filter((a) => a.rows.length > 0);
    const failing = agents.filter((a) =>
      q.firing
        ? meets(q.rule, a.rows[0], a.baseline)
        : inARow(q.rule, a.rows, a.baseline) && !planned(a.agentId),
    );
    const on =
      failing.length >= q.rule.min_agents! || (!!q.firing && failing.length === agents.length);
    const shown = on ? failing : agents.filter((a) => !failing.includes(a));
    const run = newestOf(shown.map((a) => a.rows[0]));
    return {
      on,
      run,
      baseline: shown.find((a) => a.rows[0] === run)?.baseline ?? null,
      quorum: { failing: failing.map((a) => a.name).sort(), total: agents.length },
    };
  };
  const answers = (windows: MaintenanceWindow[], now: Date): Answer[] =>
    questions.flatMap((q) => {
      const s = see(q, windows, now);
      return s ? [{ q, ...s }] : [];
    });

  const now = new Date();
  const seen = answers([], now);
  if (!seen.some((a) => a.on && !a.q.firing)) return seen;
  // planned maintenance holds new alerts back; a problem that outlasts it is announced by the first result after it
  const windows = await windowsBetween(db, org, now, now);
  return windows.length ? answers(windows, now) : seen;
}

/** What an event keeps of what was seen. */
export const seenDetail = (rule: Rule, since: string, s: Sight): EventDetail => ({
  since,
  reading: cut(readingOf(rule, s.run ?? undefined, s.baseline), 1000),
  ...(s.quorum ? { quorum: s.quorum } : {}),
  ...(s.baseline ? { usual: { ms: Math.round(s.baseline.median), basis: s.baseline.basis } } : {}),
});

/** The shortest that can be said of an alert: which rule, which check and where. */
export const shortText = (
  label: string,
  rule: Pick<Rule, 'kind' | 'min_agents' | 'name'>,
  check: string,
  agent: string,
): string =>
  `[${label}] ${rule.name}: ${check}${rule.kind === 'no_data' ? '' : ` from ${rule.min_agents ? 'several locations' : agent}`}`;

/**
 * Makes the changes that still apply, and writes the event of each with them. A change is made only from the state it was decided on, so of
 * two servers that decide the same one, one makes it. Returns whether any was made.
 */
async function write(db: Db, org: string, changes: Answer[]): Promise<boolean> {
  const hidden = changes.some((c) => c.on && c.q.agentId === null)
    ? (await systemAgent(db, org)).id
    : '';
  const keyed = changes.flatMap((c) => {
    if (!c.run) return [];
    const agentId = c.q.firing?.agentId ?? c.q.agentId ?? hidden;
    const of = { ruleId: c.q.rule.id, checkId: c.q.check.id, agentId };
    return [{ ...c, run: c.run, of, key: alertKey(of) }];
  });
  const starts = keyed.filter((c) => c.on);
  const ends = keyed.filter((c) => !c.on);
  return inTransaction(db, async (client) => {
    await holdRules(
      client,
      keyed.map((c) => c.of.ruleId),
      keyed.map((c) => c.of.checkId),
    );
    const since = new Map<string, string>();
    const made = (rows: (AlertKey & { since: string })[]) => {
      for (const r of rows) since.set(alertKey(r), r.since);
    };
    if (starts.length)
      made(
        (
          await client.query<AlertKey & { since: string }>(
            `INSERT INTO alert_state (rule_id, check_id, agent_id, state, fired_run_uid, reading)
             SELECT r.id, c.id, a.id, 'firing', w.run_uid, w.reading
               FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::text[]) AS w(rule_id, check_id, agent_id, run_uid, reading)
               JOIN alert_rules r ON r.id = w.rule_id AND r.enabled JOIN checks c ON c.id = w.check_id AND c.enabled
               JOIN agents a ON a.id = w.agent_id AND (a.system OR ${RUNS})
              ORDER BY r.id, c.id, a.id FOR KEY SHARE OF a
             ON CONFLICT (rule_id, check_id, agent_id) DO UPDATE
                SET state = 'firing', since = now(), acked_by = NULL, acked_at = NULL, ack_note = NULL, last_notified = NULL, reminded_at = NULL,
                    told_at = NULL, escalated_at = NULL, fired_run_uid = excluded.fired_run_uid, reading = excluded.reading
              WHERE alert_state.state <> 'firing'
             RETURNING rule_id AS "ruleId", check_id AS "checkId", agent_id AS "agentId", to_json(since)#>>'{}' AS since`,
            [
              starts.map((c) => c.of.ruleId),
              starts.map((c) => c.of.checkId),
              starts.map((c) => c.of.agentId),
              starts.map((c) => c.run.uid),
              starts.map((c) => cut(readingOf(c.q.rule, c.run, c.baseline), 1000)),
            ],
          )
        ).rows,
      );
    if (ends.length)
      made(
        await endAlerts(
          client,
          ends.map((c) => ({ ...c.of, since: c.q.firing!.since })),
        ),
      );
    const events = keyed.filter((c) => since.has(c.key));
    await announce(
      client,
      org,
      events.map((c) => ({
        ...c.of,
        rule: c.q.rule.name,
        slug: c.q.check.slug,
        agent: c.on && c.q.rule.kind === 'no_data' ? '' : c.run.agentName, // nobody reported it
        state: c.on ? 'firing' : 'ok',
        message: shortText(c.on ? 'FIRING' : 'RESOLVED', c.q.rule, c.q.check.name, c.run.agentName),
        runUid: c.run.uid,
        detail: seenDetail(c.q.rule, since.get(c.key)!, c),
      })),
    );
    return events.length > 0;
  });
}

/** Ends alerts that are still firing since the time given. Returns those it ended. */
export async function endAlerts<T extends AlertKey & { since: string }>(
  client: Pick<Db, 'query'>,
  alerts: T[],
): Promise<(AlertKey & { since: string })[]> {
  const { rows } = await client.query<AlertKey & { since: string }>(
    `WITH was AS (
       SELECT s.rule_id, s.check_id, s.agent_id, s.since
         FROM alert_state s JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[]) AS w(rule_id, check_id, agent_id, since)
           ON w.rule_id = s.rule_id AND w.check_id = s.check_id AND w.agent_id = s.agent_id AND w.since = s.since
        WHERE s.state = 'firing' ORDER BY s.rule_id, s.check_id, s.agent_id FOR UPDATE OF s
     )
     UPDATE alert_state s SET state = 'ok', since = now(), acked_by = NULL, acked_at = NULL, ack_note = NULL, last_notified = NULL,
            reminded_at = NULL, told_at = NULL, escalated_at = NULL
       FROM was WHERE s.rule_id = was.rule_id AND s.check_id = was.check_id AND s.agent_id = was.agent_id
     RETURNING s.rule_id AS "ruleId", s.check_id AS "checkId", s.agent_id AS "agentId", to_json(was.since)#>>'{}' AS since`,
    [
      alerts.map((a) => a.ruleId),
      alerts.map((a) => a.checkId),
      alerts.map((a) => a.agentId),
      alerts.map((a) => a.since),
    ],
  );
  return rows;
}

/**
 * What the results say now about alerts that are firing, by their key. One that is not firing any more, or whose rule does not watch the check
 * any more, is left out; one that has no results left to go by is still on.
 */
export async function lookAgain(
  { db, cfg }: Sender,
  org: string,
  alerts: AlertKey[],
): Promise<Map<string, Sight & { rule: Rule; check: { slug: string; name: string } }>> {
  const ids = [...new Set(alerts.map((a) => a.checkId))];
  const rules = await rulesFor(db, org, ids);
  const checks = await checksOf(db, org, ids);
  const firing = await firingOn(db, ids);
  const asked = alerts.flatMap((a): Question[] => {
    const rule = rules.find((r) => r.id === a.ruleId);
    const check = checks.find((c) => c.id === a.checkId);
    if (!rule || !check || !covers(rule, check)) return [];
    const q = { rule, check, agentId: perCheck(rule) ? null : a.agentId };
    const f = firing(q);
    return f?.agentId === a.agentId ? [{ ...q, firing: f }] : [];
  });
  const seen = new Map(
    (await look(db, org, asked, new Baselines(db, cfg))).map(({ q, ...sight }) => [q, sight]),
  );
  const none: Sight = { on: true, run: null, baseline: null, quorum: null };
  return new Map(
    asked.map((q) => [
      alertKey({ ruleId: q.rule.id, checkId: q.check.id, agentId: q.firing!.agentId }),
      { ...(seen.get(q) ?? none), rule: q.rule, check: q.check },
    ]),
  );
}
