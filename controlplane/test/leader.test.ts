import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers';
import { startLeader } from '../src/leader';
import { startLoops } from '../src/scheduler';
import { testConfig } from './helpers';

const until = async (f: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return f();
};

describe('replicas and the leader lock', () => {
  it('exactly one of several replicas leads, and another takes over when it stops', async () => {
    const dbs = [await freshDb(), await freshDb(), await freshDb()];
    const ls = dbs.map((d) => startLeader(d, { intervalMs: 40 }));
    try {
      assert.ok(await until(() => ls.some((l) => l.isLeader())), 'someone leads');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(ls.filter((l) => l.isLeader()).length, 1, 'never two leaders');
      const lead = ls.findIndex((l) => l.isLeader());
      await ls[lead].stop();
      assert.ok(
        await until(() => ls.some((l, i) => i !== lead && l.isLeader())),
        'a standby takes over',
      );
      assert.equal(ls.filter((l) => l.isLeader()).length, 1);
    } finally {
      for (const l of ls) await l.stop();
      for (const d of dbs) await d.end();
    }
  });

  it('takes over when the leader’s database connection dies', async () => {
    const [a, b, killer] = [await freshDb(), await freshDb(), await freshDb()];
    const la = startLeader(a, { intervalMs: 40 });
    try {
      assert.ok(await until(() => la.isLeader()));
      const lb = startLeader(b, { intervalMs: 40 });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(lb.isLeader(), false, 'a standby waits');
      await killer.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = 727275 AND granted AND pid <> pg_backend_pid()`,
      );
      assert.ok(
        await until(() => lb.isLeader()),
        'the standby leads after the lock holder is killed',
      );
      assert.ok(await until(() => !la.isLeader()), 'the old leader notices');
      await lb.stop();
    } finally {
      await la.stop();
      for (const d of [a, b, killer]) await d.end();
    }
  });

  it('background loops only run on the leader', async () => {
    const db = await freshDb();
    let ticks = 0;
    const orig = db.query.bind(db) as typeof db.query;
    (db as any).query = (...a: unknown[]) => {
      if (String(a[0]).includes('FROM jobs') || /schedule/i.test(String(a[0]))) ticks++;
      return (orig as any)(...a);
    };
    const flag = { v: false };
    const stop = startLoops(db, testConfig(), { isLeader: () => flag.v });
    try {
      await new Promise((r) => setTimeout(r, 2300));
      const idle = ticks;
      flag.v = true;
      await new Promise((r) => setTimeout(r, 2300));
      assert.equal(idle, 0, 'a standby runs nothing');
      assert.ok(ticks > 0, 'the leader runs the loops');
    } finally {
      stop();
      await db.end();
    }
  });
  it('stops leading when the leader’s connection goes silent instead of closing', async () => {
    let silent = false;
    const client = {
      on() {},
      release() {},
      query: () => (silent ? new Promise(() => {}) : Promise.resolve({ rows: [{ ok: true }] })),
    };
    const l = startLeader({ connect: async () => client } as never, {
      intervalMs: 30,
      timeoutMs: 100,
    });
    try {
      assert.ok(await until(() => l.isLeader()));
      silent = true;
      assert.ok(
        await until(() => !l.isLeader(), 2000),
        'a connection that never answers is a lost lock',
      );
    } finally {
      silent = false;
      await l.stop();
    }
  });
});
