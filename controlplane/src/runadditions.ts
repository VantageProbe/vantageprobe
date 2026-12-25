import { bulkInsert, inColumns, type RowOf } from './bulk';
import { BusyError, Coalescer, inHalves } from './coalesce';
import { checkAdditionShape } from './contract';
import { asTeam, inTransaction, type Db } from './db';
import { HttpError } from './httperror';
import type { AgentRow, Deps } from './ingest';
import { namesOn } from './ipinfo';
import type { Judged } from './pendingeval';
import { UNREADABLE, type FindJobs, type GivenCheck } from './resultjobs';
import {
  addressesOn,
  dataWith,
  exportedPath,
  HOPS,
  isMap,
  jobIdOf,
  readPath,
  storedPath,
  type ResultJob,
  type StoredPath,
} from './resultrows';
import { scrubValues } from './secrets';

/**
 * What an agent adds to a run it has already reported. Tracing the network path takes seconds, and half a minute where routers do not answer.
 * Neither the outcome of a run nor its alerts wait for that: the result says that its path is still to come (path_pending), and the path
 * follows when it is there, in the same list as the results, as an item that has `adds` in the place of a status:
 *
 *   {"job_id": 42, "adds": {"path_target": "example.com", "path_jitter_ms": 0.4, "hops": [...]}}
 *
 * An addition never changes what the run found: its status, its error and its times stay. The first one counts, and only while the run waits
 * for it, so that sending one twice does no harm.
 */

export interface Addition {
  job_id: number;
  data: Record<string, unknown>;
}

/** What can follow a run. Anything else in an addition is left out. */
const LATE = [
  'path_target',
  'path_measured_at',
  'path_note',
  'path_jitter_ms',
  'hops',
  'multipath',
  'proxy',
] as const;

/** The part of a run's data that can follow it. */
export const lateFacts = (data: Record<string, unknown> | null): Record<string, unknown> =>
  Object.fromEntries(LATE.filter((k) => data?.[k] !== undefined).map((k) => [k, data![k]]));

/** Reads an item of a request that adds to a run. Null when it is a result. */
export function readAddition(raw: unknown): Addition | null {
  if (!isMap(raw) || raw.adds === undefined || raw.status !== undefined) return null;
  checkAdditionShape(raw);
  if (!isMap(raw.adds)) throw new HttpError(400, 'adds must be an object');
  return { job_id: jobIdOf(raw), data: lateFacts(raw.adds) };
}

/** What became of an addition. The alert rules about the path can now be looked at, with what it says. */
export type AdditionOutcome =
  | { uid: string; judge: Judged | null }
  | { status: number; error: string };

/** Takes in what agents add to their runs, each answered on its own after it was committed. */
export function additionIntake(
  deps: Pick<Deps, 'db' | 'cfg' | 'dns' | 'otlp'>,
  findJobs: FindJobs,
): (agent: AgentRow, additions: Addition[]) => Promise<AdditionOutcome[]> {
  const add = additionStore(deps.db, deps.cfg.dbPoolMax);

  const takeIn = async (
    agent: AgentRow,
    job: ResultJob,
    addition: PreparedAddition,
  ): Promise<AdditionOutcome> => {
    const { uid, data, path } = addition;
    let what: Added;
    try {
      what = await add(job.org_id, addition);
    } catch (e) {
      const error =
        e instanceof BusyError ? e.message : 'the network path could not be stored just now';
      return { status: 503, error };
    }
    if (what && 'refused' in what) return { status: 400, error: what.refused };
    if (job.manual) return { uid, judge: null };
    if (what) deps.otlp?.record(exportedPath(job, agent, data, path, what));
    // Also when it had come before: a server may have stopped before it looked at the rules.
    const latest = {
      status: '',
      error: null,
      duration_ms: null,
      dest_loss_pct: what ? what.loss : (path?.destLoss ?? null),
      data,
    };
    return { uid, judge: { uid, checkId: job.check_id, agentId: agent.id, latest } };
  };

  return async (agent, additions) => {
    const jobs = await findJobs(
      agent,
      additions.map((a) => a.job_id),
      true,
    );
    const out: AdditionOutcome[] = new Array(additions.length);
    const known: (Known & { at: number })[] = [];
    additions.forEach(({ job_id, data }, at) => {
      const { job, given } = jobs.get(job_id) ?? {};
      if (!job) out[at] = { status: 404, error: 'unknown job' };
      else if (job.job_status !== 'done')
        out[at] = { status: 409, error: 'its run was not reported' };
      else if (!given) out[at] = { status: 400, error: UNREADABLE };
      else known.push({ at, job, given, data });
    });
    const prepared = await prepare(deps, agent, known);
    await Promise.all(
      known.map(async ({ at, job }, i) => {
        out[at] = await takeIn(agent, job, prepared[i]);
      }),
    );
    return out;
  };
}

interface Known {
  job: ResultJob;
  given: GivenCheck;
  data: Record<string, unknown>;
}

/** An addition ready to be written. */
interface PreparedAddition {
  uid: string;
  agentId: string;
  /** When its job was handed out. The run did not begin before that, which says where to look for it. */
  leased: Date;
  data: Record<string, unknown>;
  path: StoredPath | null;
}

/** Reads the paths in additions the way those in results are read: secrets taken out, addresses named, the hops looked at. */
async function prepare(
  { db, dns }: Pick<Deps, 'db' | 'dns'>,
  agent: AgentRow,
  additions: Known[],
): Promise<PreparedAddition[]> {
  const read = additions.map(({ job, given: { config, secrets }, data: raw }) => {
    const data = scrubValues(raw, secrets);
    return { job, config, data, found: readPath(job.type, { status: 'passed', data }) };
  });
  const names = await namesOn(
    db,
    dns,
    read.map(({ config, found }) => ({
      ips: found ? addressesOn(found) : [],
      reverse: config.rdns !== false,
    })),
  );
  return read.map(({ job, config, data, found }, i) => {
    const note = data.path_note;
    const path = found && storedPath(found, { type: job.type, config, note, addresses: names[i] });
    return {
      uid: `job-${job.id}`,
      agentId: agent.id,
      leased: job.leased_at ?? job.scheduled_for,
      data: dataWith(data, path),
      path,
    };
  });
}

/** What an addition led to: the run as it is now, null when there was nothing to add to any more, or why the addition was refused. */
type Added = { ts: Date; loss: number | null; jitter: unknown } | null | { refused: string };

const ADDED = {
  uid: 'text',
  agent_id: 'uuid',
  data: 'jsonb',
  path_sig: 'text',
  dest_loss_pct: 'float4',
  problem_hop: 'int4',
} as const;

/**
 * The loss a run measured itself (a ping's) counts more than the one its path shows. The clock of an agent can put the start of a run before
 * its job was handed out, hence the day.
 */
const ADD = `
  UPDATE runs r
     SET path_pending = NULL,
         path_sig = COALESCE(w.path_sig, r.path_sig),
         problem_hop = COALESCE(w.problem_hop, r.problem_hop),
         dest_loss_pct = COALESCE(r.dest_loss_pct, w.dest_loss_pct),
         extra = r.extra || jsonb_build_object('data', CASE WHEN jsonb_typeof(r.extra->'data') = 'object' THEN r.extra->'data' ELSE '{}' END || w.data)
    FROM unnest($1::text[], $2::uuid[], $3::jsonb[], $4::text[], $5::float4[], $6::int4[]) AS w(uid, agent_id, data, path_sig, dest_loss_pct, problem_hop)
   WHERE r.uid = w.uid AND r.agent_uuid = w.agent_id AND r.path_pending AND r.ts >= $7::timestamptz - interval '1 day'
  RETURNING r.uid, r.ts, r.check_id, r.dest_loss_pct AS loss, r.extra->'data'->'jitter_ms' AS jitter,
            EXISTS (SELECT 1 FROM hops h WHERE h.run_uid = r.uid AND h.ts = r.ts) AS has_hops`;

/** One transaction for all of them. Open pages hear that these checks have something new to show. */
const addTogether = (db: Db, org: string, items: PreparedAddition[]): Promise<Added[]> =>
  inTransaction(db, async (client) => {
    const first = new Map<string, PreparedAddition>();
    for (const i of items) if (!first.has(i.uid)) first.set(i.uid, i);
    const rows = [...first.values()].map((i): RowOf<typeof ADDED> => {
      const { signature, destLoss, problemHop } = i.path ?? {};
      return {
        uid: i.uid,
        agent_id: i.agentId,
        data: i.data,
        path_sig: signature,
        dest_loss_pct: destLoss,
        problem_hop: problemHop,
      };
    });
    const earliest = new Date(Math.min(...items.map((i) => i.leased.getTime())));
    const { rows: runs } = await client.query<{
      uid: string;
      ts: Date;
      check_id: string | null;
      loss: number | null;
      jitter: unknown;
      has_hops: boolean;
    }>(ADD, [...inColumns(ADDED, rows), earliest]);
    const hops = runs.flatMap((r) => {
      const found = r.has_hops ? [] : (first.get(r.uid)!.path?.hops ?? []);
      return found.map((h) => ({ run_uid: r.uid, org_id: org, ts: r.ts, ...h }));
    });
    await bulkInsert(client, 'hops', HOPS, hops);
    const checks = [...new Set(runs.flatMap((r) => r.check_id ?? []))];
    if (checks.length)
      await client.query(`SELECT changes_notify('r', $1::uuid, $2::uuid[])`, [org, checks]);
    const of = new Map(runs.map(({ uid, ts, loss, jitter }) => [uid, { ts, loss, jitter }]));
    return items.map((i) => (first.get(i.uid) === i ? (of.get(i.uid) ?? null) : null));
  });

/** Most additions, and most rows, written by one transaction, and how long the oldest may wait before new ones are turned away. */
const MAX_ADDITIONS = 200;
const MAX_ROWS = 5000;
const MAX_WAIT_MS = 10_000;

/** Writes additions, those of several agents of a team in one transaction when they arrive together. */
function additionStore(
  db: Db,
  poolMax: number,
): (org: string, addition: PreparedAddition) => Promise<Added> {
  const round = (org: string, items: PreparedAddition[]): Promise<Added[]> =>
    asTeam(org, () =>
      inHalves(
        items,
        (some) => addTogether(db, org, some),
        async ({ uid }, why): Promise<Added> => {
          console.error(`${uid}: its network path was refused by the database (${why})`);
          return { refused: `the network path could not be stored: ${why}` };
        },
      ),
    );
  const rounds = new Coalescer(round, {
    perKey: 1,
    overall: Math.max(1, Math.floor(poolMax * 0.1)), // results come first
    maxItems: MAX_ADDITIONS,
    maxWeight: MAX_ROWS,
    maxWaitMs: MAX_WAIT_MS,
  });
  return (org, addition) => rounds.add(org, addition, 1 + (addition.path?.hops.length ?? 0));
}
