// What an agent says it costs to run: its own memory and CPU, measured by the agent itself (agent/selfusage.go) and
// sent with every heartbeat or device check-in. Shown so anyone can see the price of running it.

export interface AgentUsage {
  rss_mb: number | null;
  heap_mb: number | null;
  cpu_pct: number | null;
  goroutines: number | null;
  open_files: number | null;
  procs: number | null;
  mem_limit_mb: number | null;
  mem_limit_from: 'GOMEMLIMIT' | 'AGENT_MEMORY_LIMIT_MB' | 'container' | null;
}

const num = (v: unknown, hi: number): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isFinite(n) && n >= 0
    ? Math.round(Math.min(hi, n) * 10) / 10
    : null;
};

/** The report as stored: known fields only, numbers bounded. */
export function parseUsage(raw: unknown): AgentUsage | null {
  const u = raw as Record<string, unknown> | null | undefined;
  if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
  const out: AgentUsage = {
    rss_mb: num(u.rss_mb, 1e7),
    heap_mb: num(u.heap_mb, 1e7),
    cpu_pct: num(u.cpu_pct, 100_000),
    goroutines: num(u.goroutines, 1e9),
    open_files: num(u.open_files, 1e9),
    procs: num(u.procs, 100_000),
    mem_limit_mb: num(u.mem_limit_mb, 1e7),
    mem_limit_from:
      u.mem_limit_from === 'GOMEMLIMIT' ||
      u.mem_limit_from === 'AGENT_MEMORY_LIMIT_MB' ||
      u.mem_limit_from === 'container'
        ? u.mem_limit_from
        : null,
  };
  return out.rss_mb !== null || out.cpu_pct !== null ? out : null;
}

const mb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`);

/** One line: "31 MB of memory (kept under 460 MB, 90% of its container's limit), 0.4% of one CPU core". */
export function usageText(u: AgentUsage): string {
  const parts: string[] = [];
  if (u.rss_mb !== null) {
    const from =
      u.mem_limit_from === 'container'
        ? ", 90% of its container's limit"
        : u.mem_limit_from
          ? `, set by ${u.mem_limit_from}`
          : '';
    parts.push(
      `${mb(u.rss_mb)} of memory${u.mem_limit_mb ? ` (kept under ${mb(u.mem_limit_mb)}${from})` : ''}`,
    );
  }
  if (u.cpu_pct !== null)
    parts.push(`${u.cpu_pct < 0.1 ? 'under 0.1' : u.cpu_pct.toFixed(1)}% of one CPU core`);
  return parts.join(', ');
}
