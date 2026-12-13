/**
 * How the devices of each group (an office, a site, a rollout) reach an app, side by side. A route is the sequence of networks the traffic crosses, not the
 * addresses of the routers: two devices in one office rarely hit the same router address twice, but they cross the same networks, and a different sequence is
 * what explains "slow only from Dubai".
 */
export interface StoredHop {
  ip?: string | null;
  asn?: number | null;
  org?: string | null;
  avg_ms?: number | null;
  loss_pct?: number | null;
}

export interface Route {
  /** The networks crossed, in order, each once in a row. Hops with no known owner (a private address, no answer) are left out. */
  networks: string[];
  /** The time to the last hop that answered, the nearest thing the trace has to the time to the app. */
  ms: number | null;
}

export function routeOf(hops: StoredHop[] | null | undefined): Route {
  const networks: string[] = [];
  let ms: number | null = null;
  for (const h of Array.isArray(hops) ? hops : []) {
    const label = (h.org ?? '').trim() || (h.asn ? `AS${h.asn}` : '');
    if (label && networks[networks.length - 1] !== label) networks.push(label);
    if (typeof h.avg_ms === 'number' && h.ip) ms = h.avg_ms;
  }
  return { networks, ms };
}

export interface RouteGroup {
  group: string;
  devices: number;
  /** The different routes seen in the group, the most common first. */
  routes: { networks: string[]; devices: number; ms: number | null }[];
}

const median = (v: number[]): number | null => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** One row per device: the group it belongs to and the route it last traced. */
export function compareGroups(
  rows: { group: string | null; hops: StoredHop[] | null }[],
): RouteGroup[] {
  const by = new Map<string, Map<string, { networks: string[]; ms: number[]; devices: number }>>();
  const devices = new Map<string, number>();
  for (const r of rows) {
    const g = r.group?.trim() || 'No group';
    const route = routeOf(r.hops);
    if (!route.networks.length) continue;
    devices.set(g, (devices.get(g) ?? 0) + 1);
    const m = by.get(g) ?? new Map();
    const key = route.networks.join(' > ');
    const cur = m.get(key) ?? { networks: route.networks, ms: [], devices: 0 };
    cur.devices++;
    if (route.ms !== null) cur.ms.push(route.ms);
    m.set(key, cur);
    by.set(g, m);
  }
  return [...by.entries()]
    .map(([group, m]) => ({
      group,
      devices: devices.get(group) ?? 0,
      routes: [...m.values()]
        .sort((a, b) => b.devices - a.devices)
        .map((x) => ({ networks: x.networks, devices: x.devices, ms: median(x.ms) })),
    }))
    .sort((a, b) => b.devices - a.devices || a.group.localeCompare(b.group));
}

/** Whether the groups do not all go the same way: a reason to show the comparison at all. */
export const routesDiffer = (groups: RouteGroup[]): boolean =>
  new Set(groups.map((g) => g.routes[0]?.networks.join(' > '))).size > 1 ||
  groups.some((g) => g.routes.length > 1);
