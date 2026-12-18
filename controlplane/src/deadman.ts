import type { Db } from './db';
import type { Config } from './config';

/**
 * A dead-man's switch: the leader calls DEADMAN_URL (healthchecks.io, Better Stack, Cronitor, any "expect a call every N minutes" service) while
 * the system is doing its job, and stays quiet when it is not, so a service outside this install raises the alarm when everything inside it is
 * too broken to. "Doing its job" means the database answers and no job has waited more than DEADMAN_MAX_BACKLOG_SECONDS for an agent. Only the
 * leader calls, so a stopped scheduler (no leader, or a leader that cannot reach Postgres) is silent too.
 */
export const deadman = { lastOk: 0, sent: 0, failed: 0, withheld: 0, lastReason: '' };

export async function deadmanTick(
  db: Db,
  cfg: Pick<Config, 'deadmanUrl' | 'deadmanMaxBacklogSeconds'>,
  fetchImpl: typeof fetch = fetch,
): Promise<'sent' | 'withheld' | 'failed' | 'off'> {
  if (!cfg.deadmanUrl) return 'off';
  let why = '';
  try {
    const r = await db.query(
      `SELECT COALESCE(extract(epoch FROM now() - min(scheduled_for)), 0)::int AS oldest FROM jobs WHERE status = 'pending'`,
    );
    if (Number(r.rows[0].oldest) > cfg.deadmanMaxBacklogSeconds)
      why = `a job has waited ${r.rows[0].oldest} s for an agent`;
  } catch (e) {
    why = `the database did not answer (${(e as Error).message})`;
  }
  if (why) {
    deadman.withheld++;
    deadman.lastReason = why;
    return 'withheld';
  }
  try {
    const res = await fetchImpl(cfg.deadmanUrl, { signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    deadman.sent++;
    deadman.lastOk = Math.floor(Date.now() / 1000);
    deadman.lastReason = '';
    return 'sent';
  } catch (e) {
    deadman.failed++;
    deadman.lastReason = `the call failed (${(e as Error).message})`;
    return 'failed';
  }
}
