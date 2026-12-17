import type { PoolClient } from 'pg';
import type { Db } from './db';

/**
 * With several control plane replicas behind a load balancer, serving requests is safe everywhere
 * (state lives in Postgres and the
 * evidence store), but the background loops (scheduling, expiry, retention, rollups) should run in
 * one place at a time.
 * The replica holding this Postgres advisory lock is the leader. The lock lives on one dedicated
 * connection, so if that replica
 * dies or loses the database, Postgres releases it and another replica takes over within a few
 * seconds.
 */
const LOCK = 727275;

export interface Leader {
  isLeader(): boolean;
  stop(): Promise<void>;
}

export function startLeader(
  db: Db,
  opts: { intervalMs?: number; timeoutMs?: number; onChange?: (leader: boolean) => void } = {},
): Leader {
  let leader = false,
    client: PoolClient | null = null,
    stopped = false,
    busy = false;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const set = (v: boolean) => {
    if (v !== leader) {
      leader = v;
      opts.onChange?.(v);
    }
  };
  const drop = async () => {
    const c = client;
    client = null;
    set(false);
    if (c) {
      try {
        c.release(true);
      } catch {
        /* already gone */
      }
    }
  };
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!client) {
        const c = await db.connect();
        c.on('error', () => {
          if (client === c) void drop();
        });
        if (stopped) {
          c.release();
          return;
        }
        client = c;
      } // a killed connection must not crash the process
      // A connection that stops answering without closing (a network partition) would otherwise leave this replica leading, and this
      // check waiting, for as long as TCP takes to give up, while the database has already released the lock to someone else. So a check
      // that takes too long counts as a lost connection.
      const c = client;
      const within = <T>(p: Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('leader check timed out')), timeoutMs);
          p.then(
            (v) => {
              clearTimeout(t);
              resolve(v);
            },
            (e) => {
              clearTimeout(t);
              reject(e);
            },
          );
        });
      if (leader)
        await within(c.query('SELECT 1')); // detects a dead connection; the lock goes with it
      else
        set(
          (await within(c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]))).rows[0].ok ===
            true,
        );
    } catch {
      await drop();
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, opts.intervalMs ?? 5000);
  void tick();
  return {
    isLeader: () => leader,
    async stop() {
      stopped = true;
      clearInterval(timer);
      const c = client;
      client = null;
      if (c) {
        try {
          if (leader) await c.query('SELECT pg_advisory_unlock($1)', [LOCK]);
        } catch {
          /* ignore */
        }
        c.release();
      }
      set(false);
    },
  };
}
