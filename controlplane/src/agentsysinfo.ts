/**
 * What an agent says about the machine it runs on: hardware, operating system, whether it is a container, and the addresses it has (internal
 * ones included). The agent only reports; this keeps known fields, bounds every number and string, and never keeps more than a person would read.
 */
export interface SysIface {
  name: string;
  addresses: string[];
}
export interface AgentSysinfo {
  hostname: string | null;
  os_name: string | null;
  os_build: string | null;
  arch: string | null;
  manufacturer: string | null;
  model: string | null;
  cpu_model: string | null;
  cpu_cores: number | null;
  mem_total_mb: number | null;
  mem_limit_mb: number | null;
  disk_total_gb: number | null;
  disk_free_gb: number | null;
  container: boolean;
  boot_time: string | null;
  primary_ip: string | null;
  interfaces: SysIface[];
}

const text = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  // control characters out, so a hostile agent cannot put markup-breaking or terminal-escape text on a page
  const t = [...v]
    .filter((c) => c >= ' ' && c !== '\x7f')
    .join('')
    .trim()
    .slice(0, max);
  return t || null;
};
const num = (v: unknown, hi: number): number | null => {
  const n = Number(v);
  return typeof v === 'number' && Number.isFinite(n) && n >= 0 && n <= hi ? n : null;
};
const ADDRESS = /^[0-9a-fA-F:.]{2,45}(\/\d{1,3})?$/;

/** The report as stored, or null when the agent sent nothing usable. */
export function parseSysinfo(raw: unknown): AgentSysinfo | null {
  const s = raw as Record<string, unknown> | null | undefined;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const boot = text(s.boot_time, 40);
  const out: AgentSysinfo = {
    hostname: text(s.hostname, 200),
    os_name: text(s.os_name, 120),
    os_build: text(s.os_build, 120),
    arch: text(s.arch, 20),
    manufacturer: text(s.manufacturer, 120),
    model: text(s.model, 120),
    cpu_model: text(s.cpu_model, 160),
    cpu_cores: num(s.cpu_cores, 4096),
    mem_total_mb: num(s.mem_total_mb, 1e9),
    mem_limit_mb: num(s.mem_limit_mb, 1e9),
    disk_total_gb: num(s.disk_total_gb, 1e9),
    disk_free_gb: num(s.disk_free_gb, 1e9),
    container: s.container === true,
    boot_time: boot && !Number.isNaN(Date.parse(boot)) ? new Date(boot).toISOString() : null,
    primary_ip: ((t) => (t && ADDRESS.test(t) ? t : null))(text(s.primary_ip, 45)),
    interfaces: [],
  };
  if (Array.isArray(s.interfaces))
    for (const i of s.interfaces.slice(0, 12)) {
      const name = text((i as { name?: unknown })?.name, 40);
      const addrs = Array.isArray((i as { addresses?: unknown })?.addresses)
        ? ((i as { addresses: unknown[] }).addresses
            .slice(0, 6)
            .map((a) => text(a, 50))
            .filter((a): a is string => !!a && ADDRESS.test(a)) as string[])
        : [];
      if (name && addrs.length) out.interfaces.push({ name, addresses: addrs });
    }
  const known = Object.entries(out).some(([k, v]) =>
    k === 'interfaces' ? (v as SysIface[]).length > 0 : k !== 'container' && v !== null,
  );
  return known ? out : null;
}

const cores = (n: number) => `${n} ${n === 1 ? 'core' : 'cores'}`;
const fmtGB = (gb: number) =>
  gb >= 1000 ? `${(gb / 1000).toFixed(1)} TB` : `${gb.toFixed(gb < 10 ? 1 : 0)} GB`;
export const fmtMemory = (mb: number) => (mb >= 1024 ? fmtGB(mb / 1024) : `${Math.round(mb)} MB`);

/** The facts as labelled rows, in the order a person reads them, leaving out what the agent could not find out. */
export function sysinfoRows(s: AgentSysinfo, now = Date.now()): [string, string][] {
  const rows: [string, string | null][] = [
    [
      'Operating system',
      [s.os_name, s.os_build ? `(${s.os_build})` : null, s.arch].filter(Boolean).join(' ') || null,
    ],
    ['Hardware', [s.manufacturer, s.model].filter(Boolean).join(' ') || null],
    [
      'Processor',
      s.cpu_model
        ? `${s.cpu_model}${s.cpu_cores ? `, ${cores(s.cpu_cores)}` : ''}`
        : s.cpu_cores
          ? cores(s.cpu_cores)
          : null,
    ],
    [
      'Memory',
      s.mem_total_mb
        ? `${fmtMemory(s.mem_total_mb)}${s.mem_limit_mb ? `, this agent limited to ${fmtMemory(s.mem_limit_mb)}` : ''}`
        : null,
    ],
    [
      'Disk',
      s.disk_total_gb
        ? `${fmtGB(s.disk_total_gb)}${s.disk_free_gb !== null ? `, ${fmtGB(s.disk_free_gb)} free` : ''}`
        : null,
    ],
    ['Runs in', s.container ? 'a container' : null],
    ['Started', s.boot_time ? bootAgo(s.boot_time, now) : null],
    ['Address used for traffic', s.primary_ip],
  ];
  return rows.filter((r): r is [string, string] => r[1] !== null);
}

function bootAgo(iso: string, now: number): string {
  const d = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  const days = Math.floor(d / 86400);
  return days >= 1
    ? `${days} day${days === 1 ? '' : 's'} ago`
    : d >= 3600
      ? `${Math.floor(d / 3600)} h ago`
      : 'less than an hour ago';
}
