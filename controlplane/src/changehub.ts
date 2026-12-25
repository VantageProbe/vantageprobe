import type { Listener } from './listener';

/**
 * Tells open pages the moment something they show has changed. Postgres sends a notification when results land, an alert starts or stops,
 * or a run is picked up or finishes (migration 092), with the team and the checks it was about, and each server hands it to the pages of
 * that team that are open on it (the /ui/events stream). A page that hears of a change asks /ui/pulse as it always has, so what it may see
 * is decided there, by the same rules as before, and a lost notification (a reconnect, a restart) costs only the delay until the page's own
 * slower check.
 */
export type ChangeKind = 'r' | 'a' | 'j';
export interface Change {
  kind: ChangeKind;
  checks: string[];
}
type Hear = (c: Change) => void;

export class ChangeHub {
  private listeners = new Map<string, Set<Hear>>();

  constructor(private readonly line: Listener) {
    line.on('vantageprobe_changes', (payload) => this.deliver(payload));
  }

  /** True while notifications arrive: pages are then told to rely on them and ask on their own only rarely. */
  get live(): boolean {
    return this.line.live;
  }

  /** For tests and metrics: how many pages are listening. */
  get listening(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  /** Hear the changes of one team; returns the way to stop. */
  subscribe(orgId: string, fn: Hear): () => void {
    const set = this.listeners.get(orgId) ?? new Set<Hear>();
    this.listeners.set(orgId, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.listeners.get(orgId) === set) this.listeners.delete(orgId);
    };
  }

  /** One notification's text: <org>|<kind>|<check>,<check>,... */
  deliver(payload: string): void {
    const [org, kind, ids] = payload.split('|');
    if (!org || (kind !== 'r' && kind !== 'a' && kind !== 'j')) return;
    const set = this.listeners.get(org);
    if (!set) return;
    const change: Change = { kind, checks: (ids ?? '').split(',').filter(Boolean) };
    for (const fn of [...set]) {
      try {
        fn(change);
      } catch {
        /* one page's trouble is not the others' */
      }
    }
  }
}

/**
 * Whether a change matters to the page at `path`: the page of a check or of one of its alerts hears of that check, the list of alerts of alerts,
 * the maps of results, and the other lists and the overview of everything.
 */
export function concerns(path: string, c: Change): boolean {
  const [page = '', id, , check] = path.split('?')[0].split('/').filter(Boolean);
  if (page === 'checks' && id) return c.checks.includes(id);
  if (page === 'alerts' && id === 'state') return c.checks.includes(check);
  if (id) return false;
  if (page === 'alerts') return c.kind === 'a';
  if (page === 'map' || page === 'mesh') return c.kind === 'r';
  return ['', 'checks', 'runs', 'dashboards', 'window'].includes(page);
}
