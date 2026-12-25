import { Coalescer } from './coalesce';
import { asTeam } from './db';
import type { AgentRow, Deps } from './ingest';
import type { ResultJob } from './resultrows';
import { jobFacts, TeamValues } from './variables';
import type { Snapshot } from './versions';

/** What the agent was given to run: the address and settings, and every secret value that was in them. */
export interface GivenCheck {
  target: string;
  config: Record<string, unknown>;
  secrets: string[];
}

/** The job a result answers. */
export interface AnsweredJob {
  job: ResultJob;
  /** Missing when the settings of the check cannot be read, and for a job that is over already unless it was asked for all the same. */
  given?: GivenCheck;
}

interface Asked {
  agentId: string;
  ids: number[];
  /** What these jobs were given is wanted although they are over: something is to be added to their runs. */
  over: boolean;
}
type Found = Map<number, AnsweredJob>;

type JobRow = Pick<
  ResultJob,
  'id' | 'job_status' | 'manual' | 'scheduled_for' | 'leased_at' | 'check_id' | 'check_version'
> & { agent_id: string; changed: boolean };
type CheckRow = Omit<ResultJob, keyof JobRow> & { check_id: string };

/** Looks up jobs of an agent by their ids. What a job that is over was given is left out, unless `over` asks for it. */
export type FindJobs = (agent: AgentRow, ids: number[], over?: boolean) => Promise<Found>;

/** Why a result cannot be taken in when a job is there and what it was given is not. */
export const UNREADABLE = 'the settings of its check cannot be read';

/** The most requests, and the most results, looked up in one round. */
const MAX_ASKED = 200;
const MAX_IDS = 2000;
/** How long the oldest waiting request may have waited before new ones are turned away: the agent keeps those results and sends them again. */
const MAX_WAIT_MS = 10_000;

/**
 * Looks up what results answer: the job, which must be the agent's own, and the check as it was when the job was handed out (the version in
 * force then, even when it was changed while the run was going). Requests that arrive while a look-up of their team is going are looked up
 * together by the next one, and each check is read and filled in once, however many results are for it.
 */
export function jobFinder({ db, cfg }: Deps): FindJobs {
  const round = (org: string, asked: Asked[]): Promise<Found[]> =>
    asTeam(org, async () => {
      const { rows: jobs } = await db.query<JobRow>(
        `SELECT j.id, j.agent_id, j.status AS job_status, j.manual, j.scheduled_for, j.leased_at, j.check_id,
                COALESCE(v.version, (SELECT min(version) FROM check_versions WHERE check_id = j.check_id)) AS check_version,
                COALESCE((SELECT max(version) FROM check_versions WHERE check_id = j.check_id) > v.version, false) AS changed
           FROM jobs j
           LEFT JOIN LATERAL (
             SELECT version FROM check_versions WHERE check_id = j.check_id AND created_at <= j.leased_at ORDER BY version DESC LIMIT 1
           ) v ON true
          WHERE j.id = ANY($1::bigint[])`,
        [asked.flatMap((a) => a.ids)],
      );
      const { rows: checks } = await db.query<CheckRow>(
        `SELECT c.id AS check_id, c.org_id, c.environment_id, c.slug, c.name, c.type, c.target, c.config, c.group_name, c.tags, o.slug AS team
           FROM checks c JOIN orgs o ON o.id = c.org_id WHERE c.id = ANY($1::uuid[])`,
        [[...new Set(jobs.map((j) => j.check_id))]],
      );
      const checkOf = new Map(checks.map((c) => [c.check_id, c]));
      const versionOf = (j: { check_id: string; check_version: number | null }) =>
        `${j.check_id} ${j.check_version}`;
      const changed = new Map(jobs.filter((j) => j.changed).map((j) => [versionOf(j), j]));
      const before = new Map<string, Snapshot>();
      if (changed.size) {
        const was = [...changed.values()];
        const { rows } = await db.query<{
          check_id: string;
          check_version: number;
          snapshot: Snapshot;
        }>(
          `SELECT v.check_id, v.version AS check_version, v.snapshot
             FROM unnest($1::uuid[], $2::int[]) AS w (check_id, version) JOIN check_versions v USING (check_id, version)`,
          [was.map((j) => j.check_id), was.map((j) => j.check_version)],
        );
        for (const r of rows) before.set(versionOf(r), r.snapshot);
      }

      const over = new Set(asked.flatMap((a) => (a.over ? a.ids : [])));
      const team = new TeamValues(db, cfg, org);
      const facts = new Map<string, Awaited<ReturnType<typeof jobFacts>>>();
      const found = new Map<number, AnsweredJob & { agent_id: string }>();
      for (const { agent_id, changed: _, ...job } of jobs) {
        const check = checkOf.get(job.check_id);
        if (!check) continue; // deleted this moment, and its jobs with it
        const was = before.get(versionOf(job));
        const then = was && {
          type: was.type,
          target: was.target,
          config: was.config,
          environment_id: was.environment_id ?? null,
        };
        const whole: ResultJob = { ...check, ...then, ...job };
        found.set(Number(job.id), { job: whole, agent_id });
        if (job.job_status === 'done' && !over.has(Number(job.id))) continue;
        if (facts.has(versionOf(job))) continue;
        try {
          facts.set(versionOf(job), await jobFacts(team, whole));
        } catch (e) {
          // settings the code trips over: only the results for this check cannot be read
          if (!(e instanceof TypeError || e instanceof RangeError)) throw e;
          console.error(`${check.slug}: its settings cannot be read (${e.message})`);
        }
      }
      await team.secrets([...facts.values()].flatMap((f) => [...f.secrets])); // one read for all of them
      const given = new Map<string, GivenCheck>();
      for (const [version, f] of facts)
        given.set(version, {
          target: f.target,
          config: (f.config ?? {}) as Record<string, unknown>,
          secrets: [...(await team.secrets(f.secrets)).values.values()],
        });

      return asked.map(({ agentId, ids }) => {
        const mine: Found = new Map();
        for (const id of ids) {
          const f = found.get(id);
          if (f?.agent_id !== agentId) continue;
          mine.set(id, { job: f.job, given: given.get(versionOf(f.job)) });
        }
        return mine;
      });
    });

  const rounds = new Coalescer<Asked, Found>(round, {
    perKey: 2,
    overall: Math.max(2, Math.floor(cfg.dbPoolMax * 0.2)),
    maxItems: MAX_ASKED,
    maxWeight: MAX_IDS,
    maxWaitMs: MAX_WAIT_MS,
  });
  return (agent, ids, over = false) =>
    rounds.add(agent.org_id, { agentId: agent.id, ids, over }, ids.length);
}
