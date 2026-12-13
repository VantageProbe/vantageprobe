import { Client } from 'pg';

/**
 * Tells open pages the moment something they show has changed. Postgres sends a notification when results land, an alert starts or stops,
 * or a run is picked up or finishes (migration 092), with the team and the checks it was about; one dedicated connection per replica
 * listens and hands each one to the pages of that team that are open on this replica (the /ui/events stream). A page that hears of a change
 * asks /ui/pulse as it always has, so what it may see is decided there, by the same rules as before, and a lost notification (a reconnect, a
 * restart) costs only the delay until the page's own slower check.
 */
export type ChangeKind = 'r' | 'a' | 'j';
export interface Change {
  kind: ChangeKind;
  checks: string[];
}
type Listener = (c: Change) => void;

export class ChangeHub {
  private listeners = new Map<string, Set<Listener>>();
  private client?: Client;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly url: string,
    private readonly log: (m: string) => void = () => undefined,
  ) {}

  start(): void {
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const c = this.client;
    this.client = undefined;
    if (c) c.end().catch(() => undefined);
  }

  /** True while the listening connection is up: pages are then told to rely on it and ask on their own only rarely. */
  get live(): boolean {
    return !!this.client;
  }

  /** For tests and metrics: how many pages are listening. */
  get listening(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  /** Hear the changes of one team; returns the way to stop. */
  subscribe(orgId: string, fn: Listener): () => void {
    const set = this.listeners.get(orgId) ?? new Set<Listener>();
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

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const c = new Client({ connectionString: this.url });
    const lost = (why: string) => {
      if (this.client === c) this.client = undefined;
      c.removeAllListeners();
      c.on('error', () => undefined);
      c.end().catch(() => undefined);
      if (this.stopped) return;
      this.log(`page notifications: connection lost (${why}); reconnecting`);
      this.timer = setTimeout(() => void this.connect(), 2000);
    };
    c.on('error', (e) => lost(e.message));
    c.on('end', () => lost('closed'));
    c.on('notification', (m) => this.deliver(m.payload ?? ''));
    try {
      await c.connect();
      await c.query('LISTEN vantageprobe_changes');
      if (this.stopped) {
        await c.end();
        return;
      }
      this.client = c;
    } catch (e) {
      lost((e as Error).message);
    }
  }
}

/** Whether a change matters to the page at `path`: a check's own page hears of that check; the lists and the overview hear of everything. */
export function concerns(path: string, c: Change): boolean {
  const parts = path.split('?')[0].split('/').filter(Boolean);
  if (parts[0] === 'checks' && parts[1]) return c.checks.includes(parts[1]);
  if (parts[0] === 'alerts') return c.kind === 'a';
  return (
    ['', 'checks', 'runs', 'dashboards', 'window'].includes(parts[0] ?? '') && parts.length <= 1
  );
}
