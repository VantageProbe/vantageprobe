import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { sha256 } from './auth';
import type { Config } from './config';
import { asSystem, setScopeOrg, type Db } from './db';
import { isJpeg, putFrame } from './framestore';
import { RateLimiter } from './ratelimit';
import { onCommit } from './testrepo';
import type { Listener } from './listener';
import type { JobWake } from './wake';
import { cleanLiveSteps, storeLive } from './livestore';

/**
 * One connection per agent, opened by the agent (outbound, on the same HTTPS port), kept open, and used both ways:
 *
 *  - The control plane tells the agent the moment something concerns it: an on-demand run was cancelled, someone opened
 *    the page of a run it is doing, the team's tests or certificates changed. Each message is only a hint to look now:
 *    the agent then asks the usual HTTP endpoint, so what it acts on is decided there, and a hint that never arrives
 *    (a reconnect, a proxy that dropped the connection) costs only the delay until the agent's own slower check.
 *  - The agent sends what a person is watching as it happens: the pictures of a recording or live run (as binary
 *    messages, without the base64 and the request per picture), and the steps of a live run.
 *
 * Every replica can serve any agent: a hint is sent with Postgres NOTIFY on the vantageprobe_agent channel, heard on each
 * replica's one listening connection (see listener.ts), and passed to the agents connected there.
 *
 * HTTP stays the way everything works without the channel (an older agent, a proxy that refuses WebSocket), so nothing
 * depends on it being open.
 */

export const CHANNEL_PATH = '/api/v1/agent/channel';
const NOTIFY_CHANNEL = 'vantageprobe_agent';
/** A connection that has not answered a ping for this long is closed (proxies drop quiet connections after a minute or so). */
const PING_MS = 25_000;
/** Most simultaneous connections one agent may hold (a reconnect can overlap the old connection for a moment). */
const MAX_PER_AGENT = 3;
/** Most bytes in one message from an agent: a picture with its header. */
const MAX_MESSAGE = 512 * 1024;
/** A picture for the same thing arriving sooner than this after the last one is dropped. */
const MIN_FRAME_GAP_MS = 80;

/** What the control plane tells an agent. */
export type Hint =
  | { t: 'cancel'; job: number }
  | { t: 'watch'; job: number }
  | { t: 'tests' }
  | { t: 'trust' };

/** Who a hint is for: one agent, every agent of a team (by id or by its tests folder), or requests waiting on this key. */
export type Target = { agent: string } | { org: string } | { slug: string } | { key: string };

interface Conn {
  ws: WebSocket;
  agent: string;
  org: string;
  slug: string;
  alive: boolean;
  lastFrame: Map<string, number>;
}

/** The connections on this replica and the requests waiting for a hint here. */
export class ChannelHub {
  private conns = new Set<Conn>();
  private waiters = new Map<string, Set<() => void>>();

  constructor(
    private readonly db: Db,
    private readonly line?: Listener,
  ) {
    line?.on(NOTIFY_CHANNEL, (p) => this.deliver(p));
  }

  get connected(): number {
    return this.conns.size;
  }

  /** Whether an agent has a channel open on this replica. */
  has(agentId: string): boolean {
    for (const c of this.conns) if (c.agent === agentId) return true;
    return false;
  }

  /** Sends a hint to whoever it is for, on whichever replica they are. */
  async send(target: Target, hint: Hint | null): Promise<void> {
    const payload = encode(target, hint);
    if (!payload) return;
    // without the listening connection nothing would hear the notification: deliver here, which is all there is then
    if (!this.line?.live) {
      this.deliver(payload);
      return;
    }
    await this.db.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, payload]);
  }

  /** Waits until a hint for key arrives (or ms pass). */
  waitFor(key: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(key) ?? new Set<() => void>();
      this.waiters.set(key, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size && this.waiters.get(key) === set) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      set.add(done);
    });
  }

  /** One notification's text, from this replica or another. */
  deliver(payload: string): void {
    const d = decode(payload);
    if (!d) return;
    const { target, hint } = d;
    if ('key' in target) {
      for (const w of [...(this.waiters.get(target.key) ?? [])]) w();
      return;
    }
    if (!hint) return;
    const text = JSON.stringify(hint);
    for (const c of this.conns) {
      const mine =
        ('agent' in target && c.agent === target.agent) ||
        ('org' in target && c.org === target.org) ||
        ('slug' in target && c.slug === target.slug);
      if (mine && c.ws.readyState === c.ws.OPEN) c.ws.send(text);
    }
  }

  add(c: Conn): void {
    // an agent that reconnects in a loop (or a copied token on many machines) cannot pile up connections
    const same = [...this.conns].filter((x) => x.agent === c.agent);
    for (const old of same.slice(0, Math.max(0, same.length - MAX_PER_AGENT + 1)))
      old.ws.close(4000, 'replaced by a newer connection');
    this.conns.add(c);
  }
  remove(c: Conn): void {
    this.conns.delete(c);
  }
  all(): Conn[] {
    return [...this.conns];
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** <kind>:<who>|<hint as JSON>, within Postgres' 8000-byte limit for a notification (a hint is a few dozen bytes). */
export function encode(target: Target, hint: Hint | null): string | null {
  const who =
    'agent' in target
      ? `a:${target.agent}`
      : 'org' in target
        ? `o:${target.org}`
        : 'slug' in target
          ? `s:${target.slug}`
          : `k:${target.key}`;
  if (who.includes('|')) return null;
  return `${who}|${hint ? JSON.stringify(hint) : ''}`;
}

export function decode(payload: string): { target: Target; hint: Hint | null } | null {
  const bar = payload.indexOf('|');
  if (bar < 3) return null;
  const kind = payload.slice(0, 2);
  const who = payload.slice(2, bar);
  let hint: Hint | null = null;
  if (bar < payload.length - 1) {
    try {
      hint = JSON.parse(payload.slice(bar + 1)) as Hint;
    } catch {
      return null;
    }
  }
  if (kind === 'a:' && UUID.test(who)) return { target: { agent: who }, hint };
  if (kind === 'o:' && UUID.test(who)) return { target: { org: who }, hint };
  if (kind === 's:') return { target: { slug: who }, hint };
  if (kind === 'k:') return { target: { key: who }, hint };
  return null;
}

const hubs = new WeakMap<Db, ChannelHub>();

/** The hub of the app using this database (one per app; tests run several apps in one process). */
export function hubFor(db: Db): ChannelHub | undefined {
  return hubs.get(db);
}

/** Tells agents something concerns them. Never fails the caller: a hint is only a hint. */
export async function hint(db: Db, target: Target, h: Hint | null): Promise<void> {
  try {
    await hubs.get(db)?.send(target, h);
  } catch {
    /* the agent finds out at its next check */
  }
}

/** The team folder of a tests repository (see orgTestsDir), or undefined for a folder that is no team's. */
export function slugOfTestsDir(testsDir: string, dir: string): string | undefined {
  const base = path.resolve(testsDir.replace(/[\\/]+$/, ''));
  const d = path.resolve(dir);
  if (d === base) return 'main';
  const prefix = `${base}.orgs${path.sep}`;
  if (d.startsWith(prefix) && !d.slice(prefix.length).includes(path.sep))
    return d.slice(prefix.length);
  return undefined;
}

/** Binary message from an agent: one byte kind (1 = live run, 2 = recording), one byte id length, the id, then the JPEG. */
export function parseFrame(buf: Buffer): { kind: 'job' | 'rec'; id: string; jpeg: Buffer } | null {
  if (buf.length < 3) return null;
  const kind = buf[0] === 1 ? 'job' : buf[0] === 2 ? 'rec' : null;
  const n = buf[1];
  if (!kind || buf.length < 2 + n + 4) return null;
  const id = buf.subarray(2, 2 + n).toString('latin1');
  if (kind === 'job' ? !/^[1-9][0-9]{0,17}$/.test(id) : !UUID.test(id)) return null;
  const jpeg = buf.subarray(2 + n);
  return isJpeg(jpeg) ? { kind, id, jpeg: Buffer.from(jpeg) } : null;
}

function refuse(socket: Duplex, code: number, text: string): void {
  socket.write(
    `HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
  );
  socket.destroy();
}

/** Serves the channel on the app's own server and port, and sends hints when the team's tests change. */
export function registerAgentChannel(
  app: FastifyInstance,
  deps: { db: Db; cfg: Config; wake?: JobWake },
): ChannelHub {
  const { db, cfg } = deps;
  const hub = new ChannelHub(db, deps.wake?.line);
  hubs.set(db, hub);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE,
    perMessageDeflate: false,
  });
  const badTokens = new RateLimiter(cfg.agentRatePerMin > 0 ? 60 : 0);

  const stopCommits = onCommit((dir) => {
    const slug = slugOfTestsDir(cfg.testsDir, dir);
    if (slug) void hint(db, { slug }, { t: 'tests' });
  });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = (req.url ?? '').split('?')[0];
    if (url !== CHANNEL_PATH) {
      refuse(socket, 404, 'Not Found');
      return;
    }
    socket.on('error', () => undefined);
    const h = req.headers.authorization;
    const token = h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!token) return refuse(socket, 401, 'Unauthorized');
    void asSystem(async () => {
      const { rows } = await db.query(
        'SELECT a.id, a.enabled, a.org_id, o.slug AS org_slug FROM agents a JOIN orgs o ON o.id = a.org_id WHERE a.token_hash = $1',
        [sha256(token)],
      );
      const a = rows[0] as
        | { id: string; enabled: boolean; org_id: string; org_slug: string }
        | undefined;
      if (!a) {
        const ip = req.socket.remoteAddress ?? '';
        return refuse(socket, badTokens.take(`bad:${ip}`).ok ? 401 : 429, 'Unauthorized');
      }
      if (!a.enabled) return refuse(socket, 403, 'Forbidden');
      wss.handleUpgrade(req, socket, head, (ws) => accept(ws, a));
    }).catch(() => refuse(socket, 500, 'Internal Server Error'));
  };

  const accept = (ws: WebSocket, a: { id: string; org_id: string; org_slug: string }) => {
    const c: Conn = {
      ws,
      agent: a.id,
      org: a.org_id,
      slug: a.org_slug,
      alive: true,
      lastFrame: new Map(),
    };
    hub.add(c);
    ws.on('pong', () => {
      c.alive = true;
    });
    ws.on('close', () => hub.remove(c));
    ws.on('error', () => ws.terminate());
    ws.on('message', (data: RawData, isBinary: boolean) => {
      void asSystem(async () => {
        setScopeOrg(a.org_id);
        await received(c, data, isBinary);
      }).catch(() => undefined);
    });
    ws.send(JSON.stringify({ t: 'hello', v: 1 }));
    void asSystem(async () => {
      setScopeOrg(a.org_id);
      await db.query('UPDATE agents SET last_seen = now() WHERE id = $1', [a.id]);
    }).catch(() => undefined);
  };

  const received = async (c: Conn, data: RawData, isBinary: boolean) => {
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (isBinary) {
      const f = parseFrame(buf);
      if (!f) return;
      const key = `${f.kind}:${f.id}`;
      const now = Date.now();
      if (now - (c.lastFrame.get(key) ?? 0) < MIN_FRAME_GAP_MS) return;
      c.lastFrame.set(key, now);
      if (c.lastFrame.size > 50) c.lastFrame.clear();
      if (f.kind === 'job') {
        await storeLive(db, c.agent, Number(f.id), null, f.jpeg);
        return;
      }
      // a picture of a recording this agent is running, for the team it belongs to
      const s = (
        await db.query(
          `SELECT org_id FROM record_sessions WHERE id = $1 AND agent_id = $2 AND status = 'running'`,
          [f.id, c.agent],
        )
      ).rows[0] as { org_id: string } | undefined;
      if (s) await putFrame(db, `rec:${f.id}`, s.org_id, f.jpeg);
      return;
    }
    let m: { t?: unknown; job?: unknown; steps?: unknown };
    try {
      m = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    if (m.t === 'live' && Number.isSafeInteger(m.job) && (m.job as number) > 0) {
      const steps = cleanLiveSteps(m.steps);
      if (steps !== null) await storeLive(db, c.agent, m.job as number, steps, null);
    }
  };

  // a connection nobody answers on is closed, so a half-open one (a laptop that slept, a proxy that forgot it) is noticed
  const pinger = setInterval(() => {
    for (const c of hub.all()) {
      if (!c.alive) {
        c.ws.terminate();
        hub.remove(c);
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        /* closed meanwhile */
      }
    }
  }, PING_MS);
  pinger.unref();

  app.server.on('upgrade', onUpgrade);
  app.addHook('preClose', async () => {
    clearInterval(pinger);
    stopCommits();
    app.server.off('upgrade', onUpgrade);
    for (const c of hub.all()) c.ws.close(1001, 'control plane shutting down');
    // one that does not answer the goodbye is not waited for
    setTimeout(() => {
      for (const c of hub.all()) c.ws.terminate();
    }, 1000).unref();
    wss.close();
    hubs.delete(db);
  });
  return hub;
}
