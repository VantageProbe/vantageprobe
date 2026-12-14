import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config';
import type { Db } from './db';
import type { Deps } from './ingest';
import type { User } from './auth';

/** What every group of interface routes (checks, agents, runs, alerts, ...) is given by registerUi in ui.ts. */
export interface UiKit {
  ui: FastifyInstance;
  deps: Deps;
  db: Db;
  cfg: Config;
  page: (reply: FastifyReply, body: string) => FastifyReply;
  U: (req: FastifyRequest) => User;
  /** The signed-in team's runs, as a sub-select (the id is our own uuid, never from the request). */
  runsOf: (req: FastifyRequest) => string;
  baseUrl: (req: FastifyRequest) => string;
  history: (
    org: string,
    n?: number,
  ) => Promise<Record<string, { status: string; duration_ms: number | null }[]>>;
  /** The last 24 hours as 48 half-hour slots for every check, oldest first. */
  history24: (org: string) => Promise<Record<string, { runs: number; failed: number }[]>>;
}
