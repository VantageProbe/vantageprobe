import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { JobWake } from '../src/wake';
import { makeApp, TEST_DB, AGENT_AUTH, type TestCtx } from './helpers';

const until = async (f: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!f() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10));
  return f();
};

// Waiting agents are woken by Postgres NOTIFY instead of being polled once a second.
describe('job notifications', () => {
  let ctx: TestCtx;
  let hub: JobWake;
  let org: string;
  let agent: string;
  let check: string;
  const db = () => ctx.db;
  before(async () => {
    hub = new JobWake(TEST_DB);
    hub.start();
    assert.ok(await until(() => hub.live), 'the listener connected');
    ctx = await makeApp({}, undefined, undefined, { wake: hub });
    org = (await db().query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    agent = (await db().query(`SELECT id FROM agents LIMIT 1`)).rows[0].id;
    check = (
      await db().query(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id, enabled) VALUES ('wk','WK','http','https://x.test',60,$1,false) RETURNING id`,
        [org],
      )
    ).rows[0].id;
  });
  after(async () => {
    hub.stop();
    await ctx.close();
  });
  const queue = (a = agent) =>
    db().query(`INSERT INTO jobs (check_id, agent_id) VALUES ($1,$2)`, [check, a]);

  it('wakes the agent a job was queued for, and only that agent', async () => {
    const other = (
      await db().query(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('wk-other','hq','wk-tok',$1) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    let mine = 0,
      theirs = 0;
    const a = hub.subscribe(agent),
      b = hub.subscribe(other);
    void a.wait(5000).then(() => {
      mine++;
    });
    void b.wait(5000).then(() => {
      theirs++;
    });
    await queue();
    assert.ok(await until(() => mine === 1), 'woken');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(theirs, 0, 'another agent keeps waiting');
    b.cancel();
    assert.equal(hub.waiting, 0, 'nothing is left registered');
    await db().query('DELETE FROM jobs');
  });

  it('a wait ends by itself at its timeout, and a cancelled subscription leaves nothing behind', async () => {
    const t = Date.now();
    await hub.subscribe(agent).wait(80);
    assert.ok(Date.now() - t >= 70 && Date.now() - t < 1000);
    const s = hub.subscribe(agent);
    s.cancel();
    assert.equal(hub.waiting, 0);
  });

  it('a job queued before the wait began is not lost (subscribe, look, then wait)', async () => {
    const s = hub.subscribe(agent); // registered first, like the request does
    await queue(); // queued between the look and the wait
    await new Promise((r) => setTimeout(r, 200));
    const t = Date.now();
    await s.wait(5000);
    assert.ok(Date.now() - t < 500, 'the wake that arrived early still ends the wait at once');
    await db().query('DELETE FROM jobs');
  });

  it('a batch of thousands of agents is split into messages under the size limit and wakes them all', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 400; i++)
      ids.push(
        (
          await db().query(
            `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1,'hq',$2,$3) RETURNING id`,
            ['wk-b' + i, 'wk-bt' + i, org],
          )
        ).rows[0].id,
      );
    let woke = 0;
    const subs = ids.map((id) => {
      const s = hub.subscribe(id);
      void s.wait(8000).then(() => {
        woke++;
      });
      return s;
    });
    await db().query(
      `INSERT INTO jobs (check_id, agent_id) SELECT $1, id FROM unnest($2::uuid[]) id`,
      [check, ids],
    );
    assert.ok(await until(() => woke === 400, 4000), `all woken (${woke})`);
    for (const s of subs) s.cancel();
    await db().query('DELETE FROM jobs');
  });

  it('after the connection drops it reconnects and wakes everyone once, so nothing queued meanwhile is missed', async () => {
    let n = 0;
    const s = hub.subscribe(agent);
    void s.wait(8000).then(() => {
      n++;
    });
    const killer = new Client({ connectionString: (hub as unknown as { url: string }).url });
    await killer.connect();
    await killer.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'LISTEN vantageprobe\\_%' AND pid <> pg_backend_pid()`,
    );
    await killer.end();
    assert.ok(await until(() => n === 1, 5000), 'woken by the drop');
    assert.ok(await until(() => hub.live, 6000), 'reconnected');
    let m = 0;
    hub
      .subscribe(agent)
      .wait(5000)
      .then(() => {
        m++;
      });
    await queue();
    assert.ok(await until(() => m === 1), 'and notifications work again');
    await db().query('DELETE FROM jobs');
  });

  it('an agent request returns a job queued while it waits, within a fraction of a second', async () => {
    const req = ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=10',
      headers: AGENT_AUTH,
    });
    await new Promise((r) => setTimeout(r, 400));
    const t = Date.now();
    await queue();
    const res = await req;
    assert.equal(res.statusCode, 200);
    assert.ok(Date.now() - t < 600, `answered ${Date.now() - t} ms after the job was queued`);
    assert.ok(res.json().job_id > 0);
    await db().query('DELETE FROM jobs');
  });

  it('idle waiting agents cost one look each, not one a second', async () => {
    const leases = { n: 0 };
    const orig = ctx.db.query.bind(ctx.db) as (...a: unknown[]) => unknown;
    (ctx.db as unknown as { query: unknown }).query = (...a: unknown[]) => {
      if (typeof a[0] === 'string' && a[0].includes("status = 'leased', leased_at")) leases.n++;
      return orig(...a);
    };
    try {
      const waits = Array.from({ length: 6 }, () =>
        ctx.app.inject({
          method: 'GET',
          url: '/api/v1/agent/jobs/next?wait=3',
          headers: AGENT_AUTH,
        }),
      );
      const rs = await Promise.all(waits);
      assert.ok(
        rs.every((r) => r.statusCode === 204),
        'nothing queued: all time out empty',
      );
      assert.ok(
        leases.n <= 12,
        `${leases.n} job lookups for 6 requests waiting 3 s (a second-by-second poll would make about 24)`,
      );
    } finally {
      (ctx.db as unknown as { query: unknown }).query = orig;
    }
  });

  it('without notifications the request still polls every second (the fallback)', async () => {
    const plain = await makeApp();
    try {
      const t = Date.now();
      const r = plain.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=5',
        headers: AGENT_AUTH,
      });
      await new Promise((x) => setTimeout(x, 300));
      const a = (await plain.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
      const o = (await plain.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
      const c = (
        await plain.db.query(
          `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id, enabled) VALUES ('fb','FB','http','https://x.test',60,$1,false) RETURNING id`,
          [o],
        )
      ).rows[0].id;
      await plain.db.query('INSERT INTO jobs (check_id, agent_id) VALUES ($1,$2)', [c, a]);
      const res = await r;
      assert.equal(res.statusCode, 200);
      assert.ok(Date.now() - t < 2500);
    } finally {
      await plain.close();
    }
  });
});
