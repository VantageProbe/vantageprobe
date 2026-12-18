import { deadman } from './deadman';
import { resultViolations } from './contract';
import type { Config } from './config';
import type { Db } from './db';
import { evidenceFor } from './evidence';
import type { OtlpExporter } from './otlp';
import { VERSION } from './metrics';
import { skippedPartitionDrops } from './partitions';

/**
 * The control plane's own health: readiness for a load balancer or orchestrator, and numbers about
 * itself for /metrics.
 * Readiness is "can this replica serve": the database answers and the evidence store works. Being
 * the leader is reported but is
 * not a condition (only one replica is, by design).
 */
export interface Runtime {
  leader?: () => boolean;
  otlp?: OtlpExporter;
  /** 1 while this replica's job NOTIFY listener is connected. */
  wakeLive?: () => boolean;
  /** 1 while this replica's page-change NOTIFY listener is connected. */
  changesLive?: () => boolean;
}
export const runtime: Runtime = {};

const counts: Record<string, number> = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
let durSum = 0,
  durN = 0,
  limited429 = 0;
export const countResponse = (code: number, seconds: number) => {
  const k = `${Math.floor(code / 100)}xx`;
  counts[k] = (counts[k] ?? 0) + 1;
  durSum += seconds;
  durN++;
  if (code === 429) limited429++;
};

let evidenceCache: { at: number; ok: boolean; error?: string } | null = null;
async function evidenceOk(cfg: Config): Promise<{ ok: boolean; error?: string }> {
  if (evidenceCache && Date.now() - evidenceCache.at < 15_000) return evidenceCache;
  let r: { ok: boolean; error?: string };
  try {
    await evidenceFor(cfg).check();
    r = { ok: true };
  } catch (e) {
    r = { ok: false, error: (e as Error).message };
  }
  evidenceCache = { at: Date.now(), ...r };
  return r;
}
export const _resetStatusCache = () => {
  evidenceCache = null;
};

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timed out')), ms).unref()),
  ]);

export async function readiness(
  db: Db,
  cfg: Config,
): Promise<{
  ready: boolean;
  version: string;
  leader: boolean;
  rls: boolean;
  database: { ok: boolean; error?: string };
  evidence: { ok: boolean; error?: string };
  /** NOTIFY listeners: reported for operators; a lost listener falls back to polling and does not fail ready. */
  listeners: { jobs: boolean; changes: boolean };
}> {
  let database: { ok: boolean; error?: string };
  try {
    await withTimeout(db.query('SELECT 1'), 2000);
    database = { ok: true };
  } catch (e) {
    database = { ok: false, error: (e as Error).message };
  }
  const evidence = database.ok
    ? await evidenceOk(cfg)
    : { ok: false, error: 'not checked: the database is down' };
  return {
    ready: database.ok && evidence.ok && (db.rls || !cfg.rlsRequired),
    version: VERSION,
    leader: runtime.leader?.() ?? false,
    rls: db.rls,
    database,
    evidence,
    listeners: {
      jobs: runtime.wakeLive?.() ?? false,
      changes: runtime.changesLive?.() ?? false,
    },
  };
}

export async function selfMetrics(db: Db, cfg: Config): Promise<string> {
  const out: string[] = [];
  const g = (name: string, help: string, type: 'gauge' | 'counter', lines: string[]) =>
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines);
  g('vantageprobe_leader', '1 if this replica runs the scheduler and retention.', 'gauge', [
    `vantageprobe_leader ${runtime.leader?.() ? 1 : 0}`,
  ]);
  g(
    'vantageprobe_notify_listener_up',
    '1 if this replica is listening for Postgres NOTIFY on the channel (jobs = agent wake-ups, changes = live UI updates).',
    'gauge',
    [
      `vantageprobe_notify_listener_up{channel="jobs"} ${runtime.wakeLive?.() ? 1 : 0}`,
      `vantageprobe_notify_listener_up{channel="changes"} ${runtime.changesLive?.() ? 1 : 0}`,
    ],
  );
  g(
    'vantageprobe_partition_drops_skipped_total',
    'Partition drops deferred because a lock could not be had within lock_timeout (retried next retention pass).',
    'counter',
    [`vantageprobe_partition_drops_skipped_total ${skippedPartitionDrops()}`],
  );
  const oldest = (
    await db.query(
      `SELECT COALESCE(extract(epoch FROM now() - min(scheduled_for)), 0) AS s FROM jobs WHERE status = 'pending'`,
    )
  ).rows[0].s;
  g(
    'vantageprobe_jobs_oldest_pending_seconds',
    'Age of the oldest job no agent has picked up. Grows when no agent is available or the scheduler is stuck.',
    'gauge',
    [`vantageprobe_jobs_oldest_pending_seconds ${Number(oldest).toFixed(0)}`],
  );
  g(
    'vantageprobe_http_requests_total',
    'Responses sent by this replica, by status class.',
    'counter',
    Object.entries(counts).map(([c, n]) => `vantageprobe_http_requests_total{code="${c}"} ${n}`),
  );
  g(
    'vantageprobe_result_contract_violations_total',
    'Agent results that did not match result.schema.json (still handled). Non-zero after an upgrade means agent and control plane disagree.',
    'counter',
    [`vantageprobe_result_contract_violations_total ${resultViolations()}`],
  );
  if (cfg.deadmanUrl)
    g(
      'vantageprobe_deadman_last_ok_timestamp_seconds',
      'When the dead-man call last succeeded (0 = never). Calls are withheld while the database is down or a job has waited too long for an agent.',
      'gauge',
      [`vantageprobe_deadman_last_ok_timestamp_seconds ${deadman.lastOk}`],
    );
  g('vantageprobe_http_rate_limited_total', 'Requests answered with 429.', 'counter', [
    `vantageprobe_http_rate_limited_total ${limited429}`,
  ]);
  g(
    'vantageprobe_http_request_duration_seconds_sum',
    'Total time spent answering requests.',
    'counter',
    [`vantageprobe_http_request_duration_seconds_sum ${durSum.toFixed(3)}`],
  );
  g('vantageprobe_http_request_duration_seconds_count', 'Requests timed.', 'counter', [
    `vantageprobe_http_request_duration_seconds_count ${durN}`,
  ]);
  const ev = await evidenceOk(cfg);
  g(
    'vantageprobe_evidence_store_up',
    '1 if the evidence store (disk or S3) passed its last write, read and delete check.',
    'gauge',
    [`vantageprobe_evidence_store_up ${ev.ok ? 1 : 0}`],
  );
  const o = runtime.otlp;
  if (o) {
    g(
      'vantageprobe_otlp_pending',
      'Results waiting to be exported to the OpenTelemetry collector.',
      'gauge',
      [`vantageprobe_otlp_pending ${o.pending}`],
    );
    g('vantageprobe_otlp_sent_total', 'Results exported.', 'counter', [
      `vantageprobe_otlp_sent_total ${o.sent}`,
    ]);
    g('vantageprobe_otlp_failures_total', 'Export attempts that failed.', 'counter', [
      `vantageprobe_otlp_failures_total ${o.failures}`,
    ]);
    g(
      'vantageprobe_otlp_dropped_total',
      'Results dropped because the collector stayed unreachable.',
      'counter',
      [`vantageprobe_otlp_dropped_total ${o.dropped}`],
    );
  }
  return out.join('\n') + '\n';
}
