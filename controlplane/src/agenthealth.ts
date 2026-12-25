import type { Db } from './db';
import { parseUsage, type AgentUsage } from './agentusage';

/**
 * What an agent says about itself (its heartbeat), and what is worth telling a person: the
 * machine's clock is wrong, results are piling up on its disk, a tool a
 * check needs is missing, or it is older than this control plane. The agent only reports facts;
 * deciding what matters, and for which agent, happens here.
 */
export interface AgentHealth {
  uptime_s: number | null;
  clock_skew_ms: number | null;
  spool_depth: number;
  spool_oldest_s: number;
  tools: Record<string, boolean>;
  os: string | null;
  /** Where its network is: the host's, a container's own, or a container whose path tools run in the host's network. */
  network: 'host' | 'container' | 'container+host-trace' | null;
  /** Its own memory and CPU, as it measured them. */
  usage: AgentUsage | null;
  /** How the agent is contained (Linux): whether it runs as root and whether Chromium keeps its own sandbox, and why not. */
  isolation: {
    root: boolean | null;
    browser_sandbox: boolean | null;
    sandbox_note: string | null;
    /** Whether each browser test is kept apart from the others and from the agent's own files, and why not. Null from an agent that does not say. */
    test_isolation: boolean | null;
    test_isolation_note: string | null;
  } | null;
}
export interface Warning {
  level: 'warn' | 'bad';
  /** A few words for a card or a list ("Clock is 6 minutes behind"); the text says why and what to do. */
  title: string;
  text: string;
}

const TOOLS = ['mtr', 'native_probe', 'ping', 'raw', 'browser', 'git'];
const int = (v: unknown, lo: number, hi: number): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isFinite(n)
    ? Math.round(Math.min(hi, Math.max(lo, n)))
    : null;
};

/** The report as stored: known fields only, numbers bounded, tools as booleans. It is read again when shown, so it keeps the agent's own names and parsing it twice changes nothing. */
export function parseHealth(raw: unknown): AgentHealth | null {
  const h = raw as Record<string, unknown> | null | undefined;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  const tools: Record<string, boolean> = {};
  const t = (h.tools ?? {}) as Record<string, unknown>;
  if (t && typeof t === 'object')
    for (const k of TOOLS) if (typeof t[k] === 'boolean') tools[k] = t[k] as boolean;
  return {
    uptime_s: int(h.uptime_s, 0, 31_536_000 * 20),
    clock_skew_ms: int(h.clock_skew_ms, -31_536_000_000, 31_536_000_000),
    spool_depth: int(h.spool_depth, 0, 10_000_000) ?? 0,
    spool_oldest_s: int(h.spool_oldest_s, 0, 31_536_000 * 20) ?? 0,
    tools,
    os:
      typeof h.os === 'string' && /^[a-z0-9]+\/[a-z0-9]+$/i.test(h.os) ? h.os.toLowerCase() : null,
    network:
      h.network === 'host' || h.network === 'container' || h.network === 'container+host-trace'
        ? h.network
        : null,
    usage: parseUsage(h.usage),
    isolation: parseIsolation(h.isolation),
  };
}

function parseIsolation(raw: unknown): AgentHealth['isolation'] {
  const i = raw as Record<string, unknown> | null | undefined;
  if (!i || typeof i !== 'object' || Array.isArray(i)) return null;
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
  const note = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
  return {
    root: bool(i.root),
    browser_sandbox: bool(i.browser_sandbox),
    sandbox_note: note(i.sandbox_note),
    test_isolation: bool(i.test_isolation),
    test_isolation_note: note(i.test_isolation_note),
  };
}

/** [major, minor, patch] of a version like 0.3.1 or v0.3.0-dev; null when it is not one. */
export function parseVersion(v: unknown): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
export const versionBehind = (agent: unknown, control: unknown): boolean => {
  const a = parseVersion(agent),
    c = parseVersion(control);
  if (!a || !c) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== c[i]) return a[i] < c[i];
  return false;
};

const dur = (s: number) =>
  s >= 172_800
    ? `${Math.round(s / 86_400)} days`
    : s >= 7_200
      ? `${Math.round(s / 3_600)} hours`
      : s >= 120
        ? `${Math.round(s / 60)} minutes`
        : `${s} seconds`;

export interface WarnInput {
  health: AgentHealth | null;
  version: string | null;
  controlVersion: string;
  needs: Set<string>;
  browserWanted: boolean;
  browserRuns: boolean;
  /** How much of its time the browser checks asked of it would take, one at a time (1 = all of it); see browserBusy. */
  browserBusy?: number;
}

/**
 * Browser checks run one at a time on an agent, so what they ask of it adds up: each check's usual run time over how often it is due.
 * A check with no runs yet counts as 40 seconds.
 */
export function browserBusy(checks: { interval_seconds: number; avg_ms: number | null }[]): number {
  let t = 0;
  for (const c of checks)
    t += (c.avg_ms && c.avg_ms > 0 ? c.avg_ms : 40000) / 1000 / Math.max(1, c.interval_seconds);
  return t;
}

/** What needs attention on one agent. `needs` is the check types it is asked to run (see agentNeeds). */
export function agentWarnings(i: WarnInput): Warning[] {
  const out: Warning[] = [];
  if (versionBehind(i.version, i.controlVersion))
    out.push({
      level: 'warn',
      title: `Update available (${i.version} → ${i.controlVersion})`,
      text: `Runs version ${i.version}, older than this control plane (${i.controlVersion}). Pull the newer agent image, or update the binary: see Agents in the documentation.`,
    });
  const h = i.health;
  if (!h) return out;
  if (h.clock_skew_ms !== null) {
    const d = Math.abs(h.clock_skew_ms) / 1000;
    if (d >= 300)
      out.push({
        level: 'bad',
        title: `Clock ${dur(Math.round(d))} ${h.clock_skew_ms < 0 ? 'ahead' : 'behind'}`,
        text: `Its clock is ${dur(Math.round(d))} ${h.clock_skew_ms < 0 ? 'ahead of' : 'behind'} the control plane's. Results are timed wrongly and certificate checks can fail: enable NTP on that machine.`,
      });
    else if (d >= 30)
      out.push({
        level: 'warn',
        title: `Clock ${dur(Math.round(d))} ${h.clock_skew_ms < 0 ? 'ahead' : 'behind'}`,
        text: `Its clock is ${dur(Math.round(d))} ${h.clock_skew_ms < 0 ? 'ahead of' : 'behind'} the control plane's: enable NTP on that machine.`,
      });
  }
  if (i.browserBusy !== undefined && i.browserBusy >= 0.8)
    out.push({
      level: i.browserBusy >= 1 ? 'bad' : 'warn',
      title: `Browser checks ${i.browserBusy >= 1 ? 'queue up' : 'may queue up'} (${Math.round(i.browserBusy * 100)}% busy)`,
      text: `Its browser checks ask for ${Math.round(i.browserBusy * 100)}% of its time, and it runs one at a time, so runs ${i.browserBusy >= 1 ? 'will' : 'may'} wait for each other. Spread the checks over more agents, lengthen an interval, or raise BROWSER_SLOTS if the machine can take it.`,
    });
  if (h.spool_depth >= 20 || (h.spool_depth > 0 && h.spool_oldest_s >= 600))
    out.push({
      level: 'warn',
      title: `${h.spool_depth} result${h.spool_depth === 1 ? '' : 's'} not sent`,
      text: `${h.spool_depth} result${h.spool_depth === 1 ? '' : 's'} are waiting on its disk, the oldest for ${dur(h.spool_oldest_s)}. It reaches the control plane but is not getting them through: look at its log.`,
    });
  const missing = (tool: string) => h.tools[tool] === false;
  const for_ = (types: string[]) => types.filter((t) => i.needs.has(t));
  // the built-in prober traces without mtr; an agent that reports it needs no mtr
  if (missing('mtr') && h.tools.native_probe !== true && for_(['traceroute']).length)
    out.push({
      level: 'bad',
      title: 'mtr not installed',
      text: 'mtr is not installed here, so its traceroute checks fail. Install mtr, or use the agent container image.',
    });
  if (missing('ping') && h.tools.native_probe !== true && for_(['ping']).length)
    out.push({
      level: 'bad',
      title: 'ping not installed',
      text: 'ping is not installed here, so its ping checks fail. Install it, or use the agent container image.',
    });
  if (
    missing('raw') &&
    (!missing('ping') || !missing('mtr')) &&
    for_(['ping', 'traceroute']).length
  )
    out.push({
      level: 'bad',
      title: 'Cannot send ICMP',
      text: 'It may not send ICMP (a container needs --cap-add NET_RAW, a service needs root or CAP_NET_RAW), so ping and traceroute fail.',
    });
  if (h.isolation?.browser_sandbox === false && h.tools.browser !== false)
    out.push({
      level: 'warn',
      title: 'Browser runs without its sandbox',
      text: `Chromium runs here without its own sandbox${h.isolation.sandbox_note ? ` (${h.isolation.sandbox_note})` : ''}, so a page that breaks out of the browser reaches the agent and its token. Run the agent container as shown on Add agent: an ordinary user, --cap-drop ALL --cap-add NET_RAW and the agent's seccomp profile. See Security in the documentation.`,
    });
  if (h.isolation?.test_isolation === false && h.tools.browser !== false)
    out.push({
      level: 'warn',
      title: 'Browser tests are not kept apart',
      text: `Browser tests here are not isolated from each other${h.isolation.test_isolation_note ? ` (${h.isolation.test_isolation_note})` : ''}, so one test can change what the next one runs, and read the agent's token. Use a host with Linux 5.13 or later and Landlock on. See Security in the documentation.`,
    });
  if (i.browserWanted && !i.browserRuns)
    out.push({
      level: 'warn',
      title: 'Cannot run browser checks',
      text: 'Browser checks are assigned to this agent or its site but it cannot run them: use the agent container image, or install Node and Playwright and set TESTS_DIR.',
    });
  return out;
}

/**
 * The check types each agent is asked to run, and whether browser checks are assigned to it that it
 * cannot run (those are not among the scheduler's pairs).
 * Two queries for any number of agents.
 */
export async function agentsNeeds(
  db: Db,
  orgId: string,
  agents: { id: string; site: string | null }[],
): Promise<Map<string, { types: Set<string>; browserWanted: boolean; busy: number }>> {
  const out = new Map<string, { types: Set<string>; browserWanted: boolean; busy: number }>(
    agents.map((a) => [a.id, { types: new Set<string>(), browserWanted: false, busy: 0 }]),
  );
  if (!agents.length) return out;
  const ids = agents.map((a) => a.id);
  for (const r of (
    await db.query(
      'SELECT p.agent_id, array_agg(DISTINCT c.type) AS types FROM eligible_pairs p JOIN checks c ON c.id = p.check_id WHERE p.agent_id = ANY($1) GROUP BY p.agent_id',
      [ids],
    )
  ).rows)
    out.get(r.agent_id)!.types = new Set(r.types as string[]);
  const wanted = (
    await db.query(
      `SELECT a.id FROM agents a WHERE a.id = ANY($2) AND EXISTS (SELECT 1 FROM checks c WHERE c.org_id = $1 AND c.enabled AND c.type = 'browser' AND (c.all_agents
       OR EXISTS (SELECT 1 FROM check_agents ca WHERE ca.check_id = c.id AND ca.agent_id = a.id) OR EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = c.id AND cs.site = a.site)))`,
      [orgId, ids],
    )
  ).rows;
  for (const r of wanted) out.get(r.id)!.browserWanted = true;
  const load = await db.query<{
    agent_id: string;
    interval_seconds: number;
    avg_ms: number | null;
  }>(
    `SELECT p.agent_id, c.interval_seconds,
            (SELECT avg(r.duration_ms) FROM (SELECT duration_ms FROM runs WHERE check_id = c.id AND agent_uuid = p.agent_id
              ORDER BY ts DESC LIMIT 10) r) AS avg_ms
     FROM eligible_pairs p JOIN checks c ON c.id = p.check_id WHERE p.agent_id = ANY($1) AND c.type = 'browser'`,
    [ids],
  );
  const by = new Map<string, { interval_seconds: number; avg_ms: number | null }[]>();
  for (const r of load.rows) by.set(r.agent_id, [...(by.get(r.agent_id) ?? []), r]);
  for (const [id, cs] of by) out.get(id)!.busy = browserBusy(cs);
  return out;
}
