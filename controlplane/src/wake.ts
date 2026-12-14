import { Client } from 'pg';

/**
 * Wakes a waiting agent request the moment a job is queued for that agent. Postgres sends a NOTIFY
 * (see migration 049) with the agent
 * ids; one dedicated connection per replica listens and hands each id to the requests waiting for
 * it. A request still looks again on
 * its own after `safetyMs`, so a lost notification (a reconnect, a restart) costs a delay, never a
 * missed job.
 */
export class JobWake {
  private waiters = new Map<string, Set<() => void>>();
  /** Other notification channels heard on the same connection (see agentchannel.ts), by channel name. */
  private extra = new Map<string, (payload: string) => void>();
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
    this.wakeAll();
  }

  /** True while the listening connection is up (waiting requests use the slow safety interval only then). */
  get live(): boolean {
    return !!this.client;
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
      this.log(`job notifications: connection lost (${why}); reconnecting`);
      this.wakeAll(); // anything queued while the line was down is found now
      this.timer = setTimeout(() => void this.connect(), 2000);
    };
    c.on('error', (e) => lost(e.message));
    c.on('end', () => lost('closed'));
    c.on('notification', (m) => {
      const other = m.channel !== 'vantageprobe_jobs' ? this.extra.get(m.channel) : undefined;
      if (other) {
        other(m.payload ?? '');
        return;
      }
      for (const id of (m.payload ?? '').split(',')) if (id) this.wake(id);
    });
    try {
      await c.connect();
      await c.query('LISTEN vantageprobe_jobs');
      for (const ch of this.extra.keys()) await c.query(`LISTEN ${ch}`);
      if (this.stopped) {
        await c.end();
        return;
      }
      this.client = c;
      this.wakeAll(); // jobs queued before the line was up
    } catch (e) {
      lost((e as Error).message);
    }
  }

  /**
   * Hears another notification channel on this replica's one listening connection. The name is a
   * fixed identifier from the code, never from input.
   */
  listen(channel: string, fn: (payload: string) => void): void {
    if (!/^[a-z_]+$/.test(channel)) throw new Error('bad channel name');
    const fresh = !this.extra.has(channel);
    this.extra.set(channel, fn);
    if (fresh && this.client) void this.client.query(`LISTEN ${channel}`).catch(() => undefined);
  }

  /** Registers interest in an agent. Call before looking for a job, so a job queued in between is not missed. */
  subscribe(agentId: string): { wait(ms: number): Promise<void>; cancel(): void } {
    let done: () => void = () => undefined;
    let timer: NodeJS.Timeout | undefined;
    const set = this.waiters.get(agentId) ?? new Set<() => void>();
    this.waiters.set(agentId, set);
    const p = new Promise<void>((resolve) => {
      done = resolve;
    });
    const wake = () => {
      cancel();
      done();
    };
    const cancel = () => {
      if (timer) clearTimeout(timer);
      set.delete(wake);
      if (!set.size && this.waiters.get(agentId) === set) this.waiters.delete(agentId);
    };
    set.add(wake);
    return {
      wait: (ms) => {
        timer = setTimeout(wake, Math.max(0, ms));
        return p;
      },
      cancel,
    };
  }

  private wake(agentId: string): void {
    for (const w of [...(this.waiters.get(agentId) ?? [])]) w();
  }
  private wakeAll(): void {
    for (const set of [...this.waiters.values()]) for (const w of [...set]) w();
  }
  /** For tests and metrics: how many requests are waiting. */
  get waiting(): number {
    let n = 0;
    for (const s of this.waiters.values()) n += s.size;
    return n;
  }
}
