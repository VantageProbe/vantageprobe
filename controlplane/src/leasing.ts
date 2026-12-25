import { randomUUID } from 'node:crypto';
import { echoAgents, peersOf } from './a2a';
import { Coalescer } from './coalesce';
import { asTeam, inTransaction, Q } from './db';
import { inboxReadKey } from './inbox';
import type { AgentRow, Deps } from './ingest';
import { returnRecording, takeRecordings, type RecordingOrder } from './recording';
import { isUuid } from './uuid';
import { resolveJobs, TeamValues, type ResolvedJob } from './variables';

/**
 * Hands jobs to the agents that ask for them. What the agents of one team ask while a round is going is answered together by the next one:
 * one statement picks the jobs for all of them, and each check is read and filled in once, however many agents run it.
 *
 * The jobs are taken and filled in within one transaction, so when anything goes wrong on the way none of them was taken.
 */

/** A lane is what a job waits in: scheduled checks, browser tests (an agent runs one at a time) and checks a person started. */
export type Lane = 'check' | 'browser' | 'manual';
const LANES: Lane[] = ['check', 'browser', 'manual'];

/** How many more jobs of each lane an agent could start now, and the most it takes in one answer. */
export type Room = Record<Lane, number> & { most: number };

/** The most jobs in one answer. An agent with room for more asks again at once. */
const MOST = 100;
/** The most asks, and the most jobs, in one round. */
const MAX_ASKS = 200;
const MAX_JOBS = 1000;
/** How long the oldest waiting ask may have waited before new ones are turned away. The agent asks again later. */
const MAX_WAIT_MS = 10_000;

/** What an agent says after a question that failed on the way: the connection broke, or the answer was cut off. */
export interface Lost {
  /** The lanes that question asked for. */
  lanes: Lane[];
  /** The jobs of those lanes and the recordings that the agent does have. Any other it was handed never reached it. */
  held: number[];
  recordings: string[];
  /** Names this question, to tell it from the older ones of the same agent that may still wait for an answer somewhere. */
  question: string;
}

/** What an agent asks for. */
export interface Wanted {
  /** How many seconds the question may be held while there is nothing to hand out. */
  wait: number;
  room: Room;
  /** Whether it takes several jobs in one answer. */
  many: boolean;
  lost?: Lost;
}

const seconds = (v: unknown) => Math.min(30, Math.max(0, Number(v) || 0));

/**
 * What the body of a question says: {"wait": 25, "room": {"check": 18, "manual": 2}}. After a question that failed on the way there is also
 * "lost", the lanes that one had asked for, and "held" and "recordings", what the agent does have of them.
 */
export function wantedOf(body: unknown): Wanted {
  const fields = (v: unknown) => (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const free = (v: unknown) => Math.min(MOST, Math.max(0, Math.trunc(Number(v)) || 0));
  const said = fields(body);
  const room = fields(said.room);
  const [check, browser, manual] = [free(room.check), free(room.browser), free(room.manual)];
  const lanes = LANES.filter((lane) => list(said.lost).includes(lane));
  return {
    wait: seconds(said.wait),
    room: { check, browser, manual, most: Math.min(MOST, check + browser + manual) },
    many: true,
    ...(lanes.length && {
      lost: {
        lanes,
        held: list(said.held).filter((id): id is number => Number.isSafeInteger(id)),
        recordings: list(said.recordings).filter(isUuid),
        question: randomUUID(),
      },
    }),
  };
}

/**
 * The same for an agent from before jobs were handed out in numbers, which says it in its address. It takes one at a time, and tells no more
 * than that its browser is busy (browser=0) or that nothing else is free (only=browser).
 */
export function wantedByOlder(query: Record<string, unknown>): Wanted {
  const check = query.only === 'browser' ? 0 : 1;
  const browser = query.browser === '0' ? 0 : 1;
  return { wait: seconds(query.wait), room: { check, browser, manual: 1, most: 1 }, many: false };
}

/** A job as the agent receives it. */
export interface HandedJob {
  job_id: number;
  /** A person started it and is watching: the agent sends its steps (and for a browser, a picture of the page) as they happen. */
  live?: true;
  /** A person started it and may cancel it: the agent asks whether they did (see /jobs/:id/cancelled), and stops it. */
  manual?: true;
  /** A browser test may read a code sent by text or email (Library, Connections): a key for its team's inboxes, for the length of the run. */
  inbox_key?: string;
  check: Record<string, unknown>;
}

/** What an agent is handed. */
export interface Handed {
  jobs: HandedJob[];
  /** Somebody asked this agent for a browser to record a test in. That comes before queued checks: they are waiting for it. */
  record?: RecordingOrder;
  /** When the jobs were taken, as the database has it. */
  at?: string;
}

export interface Ask {
  agent: AgentRow;
  room: Room;
  many: boolean;
  lost?: Lost;
  /** True when nobody waits for the answer any more. */
  over: () => boolean;
}

/** The answer to an ask; `again` when another ask of the same agent was in the round, and this one has to go in the next. */
type Answer = Handed & { again?: true };

interface Leased {
  id: string;
  agent_id: string;
  lane: Lane;
  check_id: string;
  manual: boolean;
  scheduled_for: Date;
  leased_at: string;
  timeout_seconds: number;
}

interface CheckRow {
  id: string;
  slug: string;
  type: string;
  target: string;
  config: Record<string, unknown> | null;
  environment_id: string | null;
}

/**
 * Fills in the checks. When one of them cannot be, because its settings are not what the code expects, the rest are done without it and
 * `trouble` says why, by check. An error of the database looks the same here, but then the next statement fails too, and the round with it.
 */
async function fillIn(
  team: TeamValues,
  checks: CheckRow[],
  trouble: Map<string, string>,
): Promise<Map<string, ResolvedJob>> {
  try {
    const all = await resolveJobs(team, checks);
    return new Map(checks.map((c, i) => [c.id, all[i]]));
  } catch (e) {
    const ready = new Map<string, ResolvedJob>();
    if (checks.length === 1) trouble.set(checks[0].id, (e as Error).message);
    else
      for (const c of checks)
        for (const [id, r] of await fillIn(team, [c], trouble)) ready.set(id, r);
    return ready;
  }
}

export interface JobDesk {
  /** What there is for this agent now, if anything. */
  ask(ask: Ask): Promise<Handed>;
  /** The agent hung up before it was answered: what it was to get waits for it again. */
  giveBack(agent: AgentRow, handed: Handed): Promise<void>;
}

export function jobDesk({ db, cfg }: Deps): JobDesk {
  /** Takes the jobs and fills them in, all or none. */
  const take = (org: string, asks: Ask[], waited: Set<Ask>, answers: Answer[]): Promise<void> => {
    const at = new Map<string, number>(); // which ask a lane of an agent belongs to
    const rows: [number, string, Lane, number, number][] = [];
    asks.forEach((ask, i) => {
      const { agent, room, many } = ask;
      if (!waited.has(ask) || (answers[i].record && !many)) return; // (that one takes one thing at a time)
      const wanted = LANES.filter((lane) => room[lane] > 0);
      if (wanted.some((lane) => at.has(`${agent.id} ${lane}`))) {
        answers[i].again = true;
        return;
      }
      for (const lane of wanted) {
        at.set(`${agent.id} ${lane}`, i);
        rows.push([i, agent.id, lane, room[lane], room.most]);
      }
    });
    if (!rows.length) return Promise.resolve();
    return inTransaction(db, async (client) => {
      const { rows: jobs } = await client.query<Leased>(
        Q.lease,
        [0, 1, 2, 3, 4].map((k) => rows.map((r) => r[k])),
      );
      if (!jobs.length) return;
      jobs.sort(
        (a, b) =>
          Number(b.manual) - Number(a.manual) ||
          a.scheduled_for.getTime() - b.scheduled_for.getTime(),
      );
      const { rows: checks } = await client.query<CheckRow>(
        'SELECT id, slug, type, target, config, environment_id FROM checks WHERE id = ANY($1::uuid[])',
        [[...new Set(jobs.map((j) => j.check_id))]],
      );
      const byId = new Map(checks.map((c) => [c.id, c]));
      const trouble = new Map<string, string>();
      const ready = await fillIn(new TeamValues(client, cfg, org), checks, trouble);
      const peers = checks.some((c) => c.type === 'a2a') ? await echoAgents(client, org) : [];
      const unreadable: string[] = [];
      for (const j of jobs) {
        const c = byId.get(j.check_id);
        const s = ready.get(j.check_id);
        if (!c || !s) {
          unreadable.push(j.id);
          continue;
        }
        const config = s.config as Record<string, unknown>;
        const watched = j.manual && (c.type === 'browser' || c.type === 'api');
        const answer = answers[at.get(`${j.agent_id} ${j.lane}`)!];
        answer.at = j.leased_at;
        answer.jobs.push({
          job_id: Number(j.id),
          ...(watched ? { live: true } : {}),
          ...(j.manual ? { manual: true } : {}),
          ...(c.type === 'browser'
            ? { inbox_key: await inboxReadKey(db, org, j.timeout_seconds + 900) }
            : {}),
          check: {
            id: c.id,
            slug: c.slug,
            type: c.type,
            target: s.target,
            timeout_seconds: j.timeout_seconds,
            // an agent-to-agent check gets the agents to test, with the team's key, as they are now
            config:
              c.type === 'a2a' ? { ...config, peers: peersOf(peers, j.agent_id, config) } : config,
            ...(Object.keys(s.env).length ? { env: s.env } : {}),
            ...(s.missing.length ? { missing_secrets: s.missing } : {}),
            ...(Object.keys(s.external).length ? { external_secrets: s.external } : {}),
            ...(s.missingVars.length ? { missing_vars: s.missingVars } : {}),
          },
        });
      }
      if (unreadable.length) {
        await client.query(
          `UPDATE jobs SET status = 'expired', finished_at = now() WHERE id = ANY($1::bigint[])`,
          [unreadable],
        );
        for (const [id, why] of trouble)
          console.error(`${byId.get(id)?.slug} was not run: its settings cannot be read (${why})`);
      }
    });
  };

  /** What agents were handed in answers that never reached them waits for them again, before anything is handed out. */
  const takeBack = async (asks: Ask[]): Promise<void> => {
    const lost = asks.flatMap(({ agent, lost }) => (lost ? [{ agent: agent.id, ...lost }] : []));
    const lanes = lost.flatMap((l) => l.lanes.map((lane) => [l.agent, lane, l.question]));
    if (!lanes.length) return;
    const held = lost.flatMap((l) => l.held.map((id) => [l.agent, id]));
    await db.query(Q.take_back, [
      ...[0, 1, 2].map((k) => lanes.map((row) => row[k])),
      ...[0, 1].map((k) => held.map((row) => row[k])),
      lost.flatMap((l) => l.recordings),
    ]);
  };

  const round = (org: string, asks: Ask[]): Promise<Answer[]> =>
    asTeam(org, async () => {
      await takeBack(asks);
      const quiet = asks.filter((a) => a.agent.quiet).map((a) => a.agent.id);
      if (quiet.length) {
        // an agent that asks is there. One whose row is being written this moment is being marked as seen by that
        await db.query(
          `UPDATE agents SET last_seen = now() WHERE id = ANY (ARRAY(
             SELECT id FROM agents WHERE id = ANY($1::uuid[]) FOR NO KEY UPDATE SKIP LOCKED))`,
          [quiet],
        );
        for (const { agent } of asks) agent.quiet = false;
      }
      // read (or made) before anything is taken: from then on it is in memory
      if (asks.some((a) => a.room.browser > 0)) await inboxReadKey(db, org, 60);
      // Handed nothing: a question whose agent hung up, or has asked anew since because an answer was lost.
      const anew = new Set(asks.filter((a) => a.lost).map((a) => a.agent.id));
      const waited = new Set(asks.filter((a) => !a.over() && (a.lost || !anew.has(a.agent.id))));
      const recordings = await takeRecordings(db, cfg, [
        ...new Set([...waited].map((a) => a.agent.id)),
      ]);
      const answers = asks.map((ask): Answer => {
        const record = waited.has(ask) ? recordings.get(ask.agent.id) : undefined;
        if (record) recordings.delete(ask.agent.id);
        return { jobs: [], ...(record ? { record } : {}) };
      });
      try {
        await take(org, asks, waited, answers);
      } catch (e) {
        for (const { record } of answers) if (record) await returnRecording(db, record.id);
        throw e;
      }
      return answers;
    });

  const rounds = new Coalescer<Ask, Answer>(round, {
    perKey: 2,
    overall: Math.max(2, Math.floor(cfg.dbPoolMax * 0.2)),
    maxItems: MAX_ASKS,
    maxWeight: MAX_JOBS,
    maxWaitMs: MAX_WAIT_MS,
  });

  return {
    async ask(ask) {
      for (let next = ask; ; next = { ...ask, lost: undefined }) {
        const { again, ...handed } = await rounds.add(ask.agent.org_id, next, ask.room.most);
        if (!again) return handed;
      }
    },
    giveBack: (agent, { jobs, record, at }) =>
      asTeam(agent.org_id, async () => {
        if (record) await returnRecording(db, record.id);
        if (jobs.length) await db.query(Q.give_back, [jobs.map((j) => j.job_id), agent.id, at]);
      }),
  };
}
