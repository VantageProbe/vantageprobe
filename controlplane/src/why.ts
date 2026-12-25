import type { Db } from './db';
import { stepDisplay } from './stepphases';

/**
 * "Where is the problem?" in a sentence or two, attached to alerts and shown on a run. It compares
 * this run's step timings with what
 * this agent normally sees for the check, looks at who else is failing right now (one site or
 * everyone), and reads the error.
 * It states what the data shows and what that points at; it does not guess beyond it.
 */
const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

export function classifyError(error: string): string {
  const e = error.toLowerCase();
  if (/enotfound|no such host|nxdomain|servfail|name resolution|could not resolve/.test(e))
    return 'The name did not resolve: look at DNS for the target, or the resolver this agent uses.';
  if (/econnrefused|connection refused/.test(e))
    return 'The connection was refused: the host is reachable but nothing is listening on that port, or a firewall rejects it.';
  if (/certificate|x509|tls|ssl handshake|unknown authority/.test(e))
    return 'The TLS handshake failed: look at the certificate (expired, wrong name, untrusted issuer) or an intercepting proxy.';
  if (/ehostunreach|enetunreach|no route to host|network is unreachable/.test(e))
    return 'There is no route to the host from this agent: a network or routing problem on the way.';
  if (/timed? ?out|etimedout|deadline exceeded/.test(e))
    return 'It timed out: the host is not answering from here (packet loss, a firewall dropping traffic, or an overloaded server).';
  if (/econnreset|connection reset|eof|broken pipe/.test(e))
    return 'The connection was cut part-way: a load balancer, proxy or server dropped it.';
  return '';
}

/** What this agent usually sees for each step of the check: the median of its passed runs over the last 7 days (the last hour left out,
 * so a slowdown in progress does not move its own baseline), for steps with at least 10 such runs. */
export async function usualSteps(
  db: Db,
  checkId: string,
  agentUuid: string,
): Promise<Map<string, number>> {
  const base = `r.check_id = $1 AND r.agent_uuid = $2 AND r.status = 'passed' AND NOT COALESCE(r.maintenance, false) AND r.ts > now() - interval '7 days' AND r.ts < now() - interval '1 hour'`;
  const [steps, total] = await Promise.all([
    db.query<{ step: string; med: number }>(
      `SELECT rs.step, percentile_cont(0.5) WITHIN GROUP (ORDER BY rs.ms) AS med FROM run_steps rs JOIN runs r ON r.uid = rs.run_uid
       WHERE ${base} GROUP BY rs.step HAVING count(*) >= 10`,
      [checkId, agentUuid],
    ),
    // the whole run's usual time, from the runs themselves (a sum of the steps' medians is not the median of the runs)
    db.query<{ med: number | null }>(
      `SELECT CASE WHEN count(r.duration_ms) >= 10 THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) END AS med FROM runs r WHERE ${base}`,
      [checkId, agentUuid],
    ),
  ]);
  const m = new Map<string, number>(steps.rows.map((r) => [r.step, Number(r.med)]));
  if (total.rows[0]?.med !== null && total.rows[0]?.med !== undefined)
    m.set('TOTAL', Number(total.rows[0].med));
  return m;
}

/** A step is slower than usual when it takes at least 50 ms and 30% longer than its usual time (both, so neither jitter on a fast step nor a small share of a slow one counts). */
export const slowerThanUsual = (ms: number, usual: number) =>
  ms - usual >= Math.max(50, usual * 0.3);
export const fasterThanUsual = (ms: number, usual: number) =>
  usual - ms >= Math.max(50, usual * 0.3);

/** Where the problem of a run is, in sentences: each is empty when there is nothing to say about it. */
export interface Why {
  /** Who else sees it, and so how far it reaches. */
  reach: string;
  /** The steps that took longer than they do for this agent. */
  slower: string;
  /** What the error points at. */
  points: string;
}

/** `steps: false` leaves out the comparison with this agent's usual step times, which reads a week of them. */
export async function explain(
  db: Db,
  checkId: string,
  runUid: string,
  { steps = true }: { steps?: boolean } = {},
): Promise<Why> {
  const why: Why = { reach: '', slower: '', points: '' };
  const run = (
    await db.query<{ status: string; error: string | null; agent_uuid: string | null }>(
      'SELECT status, error, agent_uuid FROM runs WHERE uid = $1 AND check_id = $2',
      [runUid, checkId],
    )
  ).rows[0];
  if (!run) return why;

  // Who else is affected right now?
  const latest = (
    await db.query<{ name: string; site: string; status: string }>(
      `SELECT a.name, a.site, r.status FROM run_latest r JOIN agents a ON a.id = r.agent_uuid
     WHERE r.check_id = $1 AND r.ts > now() - interval '20 minutes' AND NOT r.maintenance AND NOT a.system ORDER BY a.name`,
      [checkId],
    )
  ).rows;
  const bad = latest.filter((r) => r.status === 'failed');
  const fine = latest.length - bad.length;
  if (run.status === 'failed' && latest.length > 1) {
    if (!fine)
      why.reach = `Every agent that ran it recently is failing (${latest.length} of ${latest.length}), so the problem is at or near the service itself, not on one agent's network.`;
    else if (bad.length) {
      const sites = [...new Set(bad.map((r) => r.site))];
      const site = sites.length === 1 ? sites[0] : '';
      const one = bad.length === 1;
      why.reach = `Only ${bad.length} of ${latest.length} agents ${one ? 'fails' : 'fail'} (${bad.map((r) => r.name).join(', ')}${site ? `, ${one ? '' : 'all '}at site ${site}` : ''}), while the other${fine === 1 ? ' still succeeds' : 's still succeed'}: the problem is between ${site ? `site ${site}` : one ? 'that agent' : 'those agents'} and the service, not the service.`;
    }
  }

  // Which step is slower than this agent normally sees?
  const took =
    steps && run.agent_uuid
      ? (
          await db.query<{ step: string; ms: number }>(
            'SELECT step, ms FROM run_steps WHERE run_uid = $1',
            [runUid],
          )
        ).rows
      : [];
  if (took.length) {
    const base = await usualSteps(db, checkId, run.agent_uuid!);
    const slow = took
      .map((s) => ({ step: s.step, ms: Number(s.ms), med: base.get(s.step) }))
      .filter(
        (s) =>
          s.med !== undefined && s.step.toUpperCase() !== 'TOTAL' && slowerThanUsual(s.ms, s.med!),
      )
      .sort((a, b) => b.ms - b.med! - (a.ms - a.med!))
      .slice(0, 3);
    if (slow.length)
      why.slower = `Slower than this agent usually sees: ${slow.map((s) => `${stepDisplay(s.step)} ${fmt(s.ms)} (usually ${fmt(s.med!)})`).join(', ')}.`;
  }

  if (run.status === 'failed' && run.error) why.points = classifyError(run.error);
  return why;
}

export const whyText = (w: Why): string => [w.reach, w.slower, w.points].filter(Boolean).join(' ');

export const explainRun = async (db: Db, checkId: string, runUid: string): Promise<string> =>
  whyText(await explain(db, checkId, runUid));
