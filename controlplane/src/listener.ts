import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

type Hear = (payload: string) => void;

/** The channel the line hears itself on. */
const CHECK = 'vantageprobe_line';

/**
 * This server's one connection for notifications. Postgres sends them (NOTIFY) when a job is queued, when something an open page shows has
 * changed, and when one server has a word for an agent connected to another.
 *
 * A connection that hears nothing looks the same as one with nothing to hear: a firewall can drop it without a word, and a pooler in
 * transaction mode never delivers anything. So the line sends itself a word every few seconds, by way of another connection, and is `live`
 * only while those arrive. Who relies on it asks more often while it is not, and is told of every gap, since what was sent then is lost.
 */
export class Listener {
  private readonly channels = new Map<string, Hear>();
  private readonly gaps: (() => void)[] = [];
  private readonly name = randomUUID();
  private client?: Client;
  private hears = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private words = 0;
  private awaited?: { word: string; heard: () => void };
  private silent = false;

  constructor(
    private readonly url: string,
    private readonly o: {
      /** Sends a notification over another connection. Without it the line uses its own, which notices a dropped connection but not a pooler. */
      send?: (channel: string, payload: string) => Promise<unknown>;
      log?: (message: string) => void;
      /** How often it checks that it hears, and how long the word may take. */
      checkEveryMs?: number;
      checkWithinMs?: number;
      /** How long after a loss it connects again. */
      retryMs?: number;
    } = {},
  ) {
    this.on(CHECK, (word) => {
      if (word === this.awaited?.word) this.awaited.heard();
    });
  }

  /** True while notifications are known to arrive. */
  get live(): boolean {
    return this.hears;
  }

  /** Hears a channel from now on. The name is a fixed word from the code, never from input. */
  on(channel: string, hear: Hear): void {
    if (!/^[a-z_]+$/.test(channel)) throw new Error('bad channel name');
    const fresh = !this.channels.has(channel);
    this.channels.set(channel, hear);
    if (fresh) void this.client?.query(`LISTEN ${channel}`).catch(() => undefined);
  }

  /** `fn` runs whenever notifications may have been missed: the line went down, came up, or is being closed. */
  onGap(fn: () => void): void {
    this.gaps.push(fn);
  }

  start(): void {
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    const c = this.client;
    this.client = undefined;
    this.hears = false;
    c?.end().catch(() => undefined);
    this.gap();
  }

  private gap(): void {
    for (const fn of this.gaps) fn();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const { log = () => undefined, checkEveryMs = 10_000, retryMs = 2000 } = this.o;
    const c = new Client({
      connectionString: this.url,
      application_name: 'vantageprobe notifications',
      keepAlive: true,
      connectionTimeoutMillis: 10_000,
    });
    let over = false;
    const lost = (why: string) => {
      if (over) return;
      over = true;
      clearTimeout(this.timer);
      const was = this.hears;
      this.client = undefined;
      this.hears = false;
      c.removeAllListeners();
      c.on('error', () => undefined);
      c.end().catch(() => undefined);
      if (this.stopped) return;
      if (was || !this.silent)
        log(
          `notifications do not arrive (${why}): waiting agents are looked at every second until they do`,
        );
      this.silent = true;
      if (was) this.gap(); // what was sent while the line was down is found now
      this.timer = setTimeout(() => void this.connect(), retryMs);
    };
    c.on('error', (e) => lost(e.message));
    c.on('end', () => lost('the connection was closed'));
    c.on('notification', (m) => this.channels.get(m.channel)?.(m.payload ?? ''));
    const check = async () => {
      const heard = await this.prove(c);
      if (over || this.stopped) return;
      if (heard === false) {
        lost(
          'nothing sent to this connection is heard on it: is there a pooler in transaction mode?',
        );
        return;
      }
      if (heard && !this.hears) {
        this.hears = true;
        if (this.silent) log('notifications arrive again');
        this.silent = false;
        this.gap(); // what was sent before the line was up
      }
      this.timer = setTimeout(() => void check(), this.hears ? checkEveryMs : retryMs);
    };
    try {
      await c.connect();
      for (const channel of this.channels.keys()) await c.query(`LISTEN ${channel}`);
      if (this.stopped) {
        await c.end();
        return;
      }
      this.client = c;
      await check();
    } catch (e) {
      lost((e as Error).message);
    }
  }

  /** Whether a word sent now is heard. Undefined when it could not be sent, which says nothing about this line. */
  private async prove(c: Client): Promise<boolean | undefined> {
    const { send = (ch, word) => c.query('SELECT pg_notify($1, $2)', [ch, word]) } = this.o;
    const word = `${this.name} ${++this.words}`;
    let late: NodeJS.Timeout | undefined;
    const heard = new Promise<boolean>((done) => {
      this.awaited = { word, heard: () => done(true) };
    });
    try {
      await send(CHECK, word);
      return await Promise.race([
        heard,
        new Promise<boolean>((done) => {
          late = setTimeout(() => done(false), this.o.checkWithinMs ?? 5000);
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(late);
      if (this.awaited?.word === word) this.awaited = undefined;
    }
  }
}
