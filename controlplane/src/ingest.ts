import type { Config } from './config';
import type { Db } from './db';
import { BusyError } from './coalesce';
import type { FetchLike } from './destinations';
import { HttpError } from './httperror';
import { namesOn, type DnsLike } from './ipinfo';
import { evaluate, waitsForPictures, type Judged } from './pendingeval';
import { redactResultData } from './redact';
import {
  addressesOn,
  exportedRun,
  prepareRun,
  readPath,
  readResult,
  type AgentResult,
  type PreparedRun,
  type ResultJob,
} from './resultrows';
import { jobFinder, UNREADABLE, type GivenCheck } from './resultjobs';
import { runStore, store } from './resultstore';
import { additionIntake, lateFacts, readAddition, type Addition } from './runadditions';
import { scrubValues } from './secrets';

/** The agent a request comes from, as its token identified it. */
export interface AgentRow {
  id: string;
  name: string;
  site: string;
  enabled: boolean;
  org_id: string;
  provider: string | null;
  region: string | null;
  /** It was not heard of for a while: asking for jobs says that it is there. */
  quiet?: boolean;
}

export interface Deps {
  db: Db;
  cfg: Config;
  dns: DnsLike;
  fetch?: FetchLike;
  mail?: import('./mailer').Mailer;
  otlp?: import('./otlp').OtlpExporter; // OpenTelemetry export of every result
  oidcFetch?: import('./oidc').OidcFetch; // tests only: stands in for the identity provider
  outside?: import('./outside').OutsideView; // public routing data for incidents (OUTSIDE_DATA); tests pass one with a stand-in fetcher
  changes?: import('./changehub').ChangeHub; // tells open pages the moment what they show changed (see changehub.ts); without it they ask every few seconds
  wake?: import('./wake').JobWake; // wakes a waiting agent the moment a job is queued for it (see wake.ts); without it agents are looked at every second
}

/** What became of one result: the run it was stored as, or why not, with the HTTP status that says whose fault it is. */
export type Outcome = { uid: string } | { status: number; error: string };

const NOT_OPEN = 'its run was cancelled, or its job given back';

/** A result and the job it answers. */
interface Answer {
  /** Its place in the request. */
  at: number;
  job: ResultJob;
  given: GivenCheck;
  result: AgentResult;
}

/**
 * Takes in what agents report. The results of one request are looked up and stored together, and together with those of other agents of the
 * team that arrive meanwhile (see resultjobs.ts and resultstore.ts). Each result is answered on its own, after it was committed and its
 * alert rules were looked at. An agent that got no answer sends its results again: the first result of a job counts, and any other is
 * answered as if it were that one.
 *
 * What an agent adds to a run it has reported before comes in the same list (see runadditions.ts), and is looked at after the results.
 */
export function resultIntake(
  deps: Deps,
): (agent: AgentRow, bodies: unknown[]) => Promise<Outcome[]> {
  const { db, cfg } = deps;
  const findJobs = jobFinder(deps);
  const runs = runStore(db, cfg.dbPoolMax);
  const addToRuns = additionIntake(deps, findJobs);

  /** Passes a stored run on to the OpenTelemetry collector, when there is one. */
  const exportRun = (run: PreparedRun): void => {
    try {
      deps.otlp?.record(exportedRun(run));
    } catch (e) {
      console.error('otlp record failed:', (e as Error).message);
    }
  };

  /** What is stored for each result: secrets and credentials taken out, the path's addresses named. */
  const prepare = async (agent: AgentRow, answers: Answer[]): Promise<PreparedRun[]> => {
    const read = answers.map(({ job, given: { target, config, secrets }, result: raw }) => {
      // The job ran with real secret values; keep them out of everything we store.
      const result = scrubValues(raw, secrets);
      // Credentials in an API or HTTP result are removed before anything is stored, whatever agent sent it.
      if (job.type === 'api' || job.type === 'http')
        result.data = redactResultData(result.data) ?? null;
      return { job, result, target, config, path: readPath(job.type, result) };
    });
    const names = await namesOn(
      db,
      deps.dns,
      read.map((r) => ({
        ips: r.path ? addressesOn(r.path) : [],
        reverse: r.config.rdns !== false,
      })),
    );
    const now = new Date();
    return read.map((r, i) =>
      prepareRun({
        ...r,
        agent,
        addresses: names[i],
        now,
        maxRequests: cfg.maxRequestsPerRun,
      }),
    );
  };

  return async (agent, bodies) => {
    const out: Outcome[] = new Array(bodies.length);
    const read = new Map<number, AgentResult>();
    /** What is added to runs that are stored, by its place in the request. */
    const additions = new Map<number, Addition>();
    bodies.forEach((body, at) => {
      try {
        const addition = readAddition(body);
        if (addition) additions.set(at, addition);
        else read.set(at, readResult(body));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        out[at] = { status: e.status, error: e.message };
      }
    });

    const jobs = read.size
      ? await findJobs(
          agent,
          [...read.values()].map((r) => r.job_id),
        )
      : new Map();
    const answers: Answer[] = [];
    /** The runs the alert rules have to look at, and the place of each in the request. */
    const judged: (Judged & { at: number })[] = [];
    const takenBefore = (at: number, job: ResultJob, result: AgentResult): void => {
      const uid = `job-${job.id}`;
      out[at] = { uid };
      // The first time it may have come without its path, which was there by the time the agent sent it again.
      if (!result.path_pending)
        additions.set(at, { job_id: result.job_id, data: lateFacts(result.data) });
      // Perhaps there was no answer because a server stopped between storing the run and looking at its alert rules. Then this is where they
      // are looked at after all; otherwise nothing changes.
      if (!job.manual && !waitsForPictures(job))
        judged.push({ at, uid, checkId: job.check_id, agentId: agent.id });
    };
    const places = new Map<number, number>();
    const copies: { at: number; of: number }[] = [];
    for (const [at, result] of read) {
      const of = places.get(result.job_id);
      if (of !== undefined) {
        copies.push({ at, of });
        continue;
      }
      places.set(result.job_id, at);
      const { job, given } = jobs.get(result.job_id) ?? {};
      if (!job) out[at] = { status: 404, error: 'unknown job' };
      else if (job.job_status === 'done') takenBefore(at, job, result);
      else if (given) answers.push({ at, job, given, result });
      else out[at] = { status: 400, error: UNREADABLE };
    }

    const prepared = answers.length ? await prepare(agent, answers) : [];
    await Promise.all(
      prepared.map(async (run, i) => {
        const { at } = answers[i];
        try {
          const what = await store(runs, run);
          if (what === 'closed') {
            // perhaps by the same result, in a request that came at the same moment
            const now = (await findJobs(agent, [Number(run.job.id)])).get(Number(run.job.id));
            if (now?.job.job_status === 'done') takenBefore(at, now.job, answers[i].result);
            else out[at] = { status: 409, error: NOT_OPEN };
          } else if (what !== 'stored') out[at] = { status: 400, error: what.refused };
          else {
            out[at] = { uid: run.uid };
            if (run.job.manual) return;
            exportRun(run);
            if (run.held) return;
            const { duration_ms, dest_loss_pct, extra } = run.run;
            judged.push({
              at,
              uid: run.uid,
              checkId: run.job.check_id,
              agentId: agent.id,
              latest: {
                status: run.status,
                error: run.error,
                duration_ms: duration_ms as number | null,
                dest_loss_pct: dest_loss_pct as number | null,
                data: extra.data as Record<string, unknown> | null,
              },
            });
          }
        } catch (e) {
          out[at] = {
            status: 503,
            error: e instanceof BusyError ? e.message : 'the result could not be stored just now',
          };
        }
      }),
    );
    if (additions.size) {
      const places = [...additions.keys()];
      const added = await addToRuns(agent, [...additions.values()]);
      added.forEach((o, i) => {
        const at = places[i];
        if ('uid' in o) {
          out[at] = { uid: o.uid };
          if (o.judge) judged.push({ ...o.judge, at });
        } else if (!out[at] || o.status >= 500) out[at] = o; // (a result that was taken before stays taken)
      });
    }
    try {
      if (judged.length) await evaluate(deps, agent.org_id, judged);
    } catch (e) {
      // not even that they are still to be looked at could be written down: sent again, they come through here once more
      console.error('alert rules not looked at:', (e as Error).message);
      for (const { at } of judged)
        out[at] = { status: 503, error: 'the alert rules could not be looked at just now' };
    }
    for (const { at, of } of copies) out[at] = out[of];
    return out;
  };
}
