import type { AgentListRow } from './pages.agents';

/** Agents shown on one page of the Agents list. */
export const AGENT_PAGE = 100;

/** The states the list can be narrowed to, with the label of each. */
export const AGENT_FILTERS = [
  ['all', 'All'],
  ['online', 'Online'],
  ['offline', 'Offline'],
  ['attention', 'Needs attention'],
  ['disabled', 'Disabled'],
  ['unplaced', 'Not on the map'],
  ['silent', 'Not listening for agent tests'],
] as const;
export type AgentFilter = (typeof AGENT_FILTERS)[number][0];

/** The columns the list can be ordered by. */
export const AGENT_SORTS = {
  status: 'What needs a look first',
  name: 'Agent',
  site: 'Site',
  seen: 'Last seen',
  version: 'Version',
} as const;
export type AgentSort = keyof typeof AGENT_SORTS;
export type Direction = 'asc' | 'desc';

/** The direction a column is ordered in the first time it is chosen: the stalest agents first for "last seen". */
export const FIRST_DIRECTION: Record<AgentSort, Direction> = {
  status: 'asc',
  name: 'asc',
  site: 'asc',
  seen: 'desc',
  version: 'asc',
};

export interface AgentView {
  filter: AgentFilter;
  q: string;
  sort: AgentSort;
  dir: Direction;
  page: number;
}

export const DEFAULT_VIEW: AgentView = {
  filter: 'all',
  q: '',
  sort: 'status',
  dir: 'asc',
  page: 1,
};

const isFilter = (v: string): v is AgentFilter => AGENT_FILTERS.some(([f]) => f === v);
const isSort = (v: string): v is AgentSort => Object.hasOwn(AGENT_SORTS, v);

/** The view a request asks for. Anything it does not understand falls back to the default, so a stale or edited link still shows the list. */
export function viewFrom(get: (name: string) => string): AgentView {
  const filter = get('f');
  const asked = get('sort');
  const sort = isSort(asked) ? asked : DEFAULT_VIEW.sort;
  const dir = get('dir');
  const page = Math.floor(Number(get('page')));
  return {
    filter: isFilter(filter) ? filter : DEFAULT_VIEW.filter,
    q: get('q').trim().slice(0, 100),
    sort,
    dir: dir === 'asc' || dir === 'desc' ? dir : FIRST_DIRECTION[sort],
    page: Number.isFinite(page) && page > 0 ? page : 1,
  };
}

/** The address of a view, leaving out everything that is the default so the plain list keeps its plain address. */
export function viewLink(view: AgentView, change: Partial<AgentView> = {}): string {
  const v: AgentView = { ...view, ...change };
  const resets = 'filter' in change || 'q' in change || 'sort' in change || 'dir' in change;
  const page = 'page' in change ? v.page : resets ? 1 : v.page;
  const params = new URLSearchParams();
  if (v.filter !== DEFAULT_VIEW.filter) params.set('f', v.filter);
  if (v.q) params.set('q', v.q);
  if (v.sort !== DEFAULT_VIEW.sort) params.set('sort', v.sort);
  if (v.dir !== FIRST_DIRECTION[v.sort]) params.set('dir', v.dir);
  if (page > 1) params.set('page', String(page));
  const qs = params.toString();
  return `/agents${qs ? `?${qs}` : ''}`;
}

/** What each agent is, for narrowing the list: its state, and whether anything is wrong with it. */
export const flagsOf = (a: AgentListRow): AgentFilter[] => {
  const out: AgentFilter[] = [!a.enabled ? 'disabled' : a.online ? 'online' : 'offline'];
  if (a.warnings.length) out.push('attention');
  if (!a.location_label) out.push('unplaced');
  if (!a.echo_port) out.push('silent');
  return out;
};

const text = (a: AgentListRow) =>
  [a.name, a.site, a.hostname, a.location_label].filter(Boolean).join(' ').toLowerCase();

// Missing values go last in either direction, so an agent with no site does not head the list when it is turned round.
function compare(sort: AgentSort, dir: Direction): (a: AgentListRow, b: AgentListRow) => number {
  const sign = dir === 'asc' ? 1 : -1;
  const byName = (a: AgentListRow, b: AgentListRow) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const present = <T>(x: T | null | undefined) => x !== null && x !== undefined && x !== '';
  const optional =
    (get: (a: AgentListRow) => string | number | null) => (a: AgentListRow, b: AgentListRow) => {
      const x = get(a);
      const y = get(b);
      if (!present(x) || !present(y))
        return present(x) === present(y) ? byName(a, b) : present(x) ? -1 : 1;
      const c =
        typeof x === 'number' && typeof y === 'number'
          ? x - y
          : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });
      return c === 0 ? byName(a, b) : sign * c;
    };
  switch (sort) {
    case 'name':
      return (a, b) => sign * byName(a, b);
    case 'site':
      return optional((a) => a.site);
    case 'version':
      return optional((a) => a.version);
    case 'seen':
      // an agent that has never been seen is the stalest of all
      return (a, b) => {
        const x = a.last_seen ? a.last_seen.getTime() : -Infinity;
        const y = b.last_seen ? b.last_seen.getTime() : -Infinity;
        return x === y ? byName(a, b) : sign * (x > y ? -1 : 1);
      };
    default:
      // what needs a look first: off and quiet agents, then the ones with something wrong, then the rest, disabled last
      return (a, b) => {
        const rank = (r: AgentListRow) =>
          !r.enabled ? 3 : !r.online ? 0 : r.warnings.length ? 1 : 2;
        const c = rank(a) - rank(b);
        return c === 0 ? byName(a, b) : sign * c;
      };
  }
}

export interface AgentListing {
  /** The agents on this page. */
  rows: AgentListRow[];
  /** How many agents match the filter and the search. */
  matching: number;
  /** How many agents there are. */
  total: number;
  pages: number;
  /** The page shown, which is the last one when a later page was asked for. */
  page: number;
  /** Each state's count over every agent, so the filter buttons say what they would show. */
  counts: Record<AgentFilter, number>;
}

/** Narrows, orders and pages the agents. Everything runs on the whole fleet before a page is cut from it. */
export function selectAgents(all: AgentListRow[], view: AgentView): AgentListing {
  const counts = Object.fromEntries(AGENT_FILTERS.map(([f]) => [f, 0])) as Record<
    AgentFilter,
    number
  >;
  counts.all = all.length;
  const flagged = all.map((a) => ({ a, flags: flagsOf(a) }));
  for (const { flags } of flagged) for (const f of flags) counts[f]++;
  const term = view.q.toLowerCase();
  const matching = flagged
    .filter(
      ({ a, flags }) =>
        (view.filter === 'all' || flags.includes(view.filter)) && (!term || text(a).includes(term)),
    )
    .map(({ a }) => a)
    .sort(compare(view.sort, view.dir));
  const pages = Math.max(1, Math.ceil(matching.length / AGENT_PAGE));
  const page = Math.min(view.page, pages);
  return {
    rows: matching.slice((page - 1) * AGENT_PAGE, page * AGENT_PAGE),
    matching: matching.length,
    total: all.length,
    pages,
    page,
    counts,
  };
}
