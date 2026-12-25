import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { asSystem, connect, migrate, setScopeOrg, type ScopedPool } from '../src/db';
import { scopeHook } from '../src/db';
import { bulkInsert, cut } from '../src/bulk';
import { makeApp, TEST_DB, type TestCtx } from './helpers';

const inScope = <T>(org: string | null, fn: () => Promise<T>): Promise<T> =>
  new Promise((resolve, reject) =>
    scopeHook(null, null, () => {
      if (org) setScopeOrg(org);
      fn().then(resolve, reject);
    }),
  );

// A pooled connection stays switched to the team it served last, so same-team work costs no extra round trips. That must never let one
// team's switch, or a leftover switch, change what another request sees.
describe('team scope on shared connections', () => {
  let ctx: TestCtx;
  let pool: ScopedPool;
  let a: string;
  let b: string;
  const names = (org: string | null) =>
    inScope(org, async () =>
      (await pool.query('SELECT slug FROM checks ORDER BY slug')).rows.map((r) => r.slug as string),
    );

  before(async () => {
    ctx = await makeApp();
    pool = connect(TEST_DB, 1); // one connection: every request below reuses the same one
    await migrate(pool);
    assert.equal(pool.rls, true, 'row-level security is active');
    a = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    b = (await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other','Other') RETURNING id`))
      .rows[0].id;
    await ctx.db.query(
      `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('in-a','A','http','https://a.test',60,$1), ('in-b','B','http','https://b.test',60,$2)`,
      [a, b],
    );
  });
  after(async () => {
    await pool.end();
    await ctx.close();
  });

  it('each team sees only its own rows, whatever the connection served before', async () => {
    assert.deepEqual(await names(a), ['in-a']);
    assert.deepEqual(await names(b), ['in-b'], 'switched to the other team');
    assert.deepEqual(await names(a), ['in-a'], 'and back');
    assert.deepEqual(await names(a), ['in-a'], 'the same team again, with no switch needed');
  });

  it('an unscoped query after a scoped one sees every team (the connection is switched back first)', async () => {
    await names(a);
    assert.deepEqual(await names(null), ['in-a', 'in-b']);
    assert.deepEqual(
      await inScope(a, () =>
        asSystem(async () =>
          (await pool.query('SELECT slug FROM checks ORDER BY slug')).rows.map((r) => r.slug),
        ),
      ),
      ['in-a', 'in-b'],
      'asSystem inside a team request',
    );
    assert.deepEqual(await names(b), ['in-b'], 'scoped again afterwards');
  });

  it('a held connection (a transaction) is scoped and cleaned up the same way', async () => {
    const seen = await inScope(a, async () => {
      const c = await pool.connect();
      try {
        return (await c.query('SELECT slug FROM checks')).rows.map((r) => r.slug);
      } finally {
        c.release();
      }
    });
    assert.deepEqual(seen, ['in-a']);
    const sys = await inScope(null, async () => {
      const c = await pool.connect();
      try {
        return (await c.query('SELECT count(*)::int AS n FROM checks')).rows[0].n;
      } finally {
        c.release();
      }
    });
    assert.equal(sys, 2, 'the next unscoped holder is not left inside a team');
  });

  it("pg's own callback-style checkout is switched back too", async () => {
    await names(b);
    const n = await new Promise<number>((resolve, reject) =>
      (
        pool as unknown as {
          connect(
            cb: (
              e: Error | undefined,
              c?: { query(s: string): Promise<{ rows: { n: number }[] }> },
              done?: () => void,
            ) => void,
          ): void;
        }
      ).connect((e, c, done) => {
        if (e || !c) return reject(e);
        c.query('SELECT count(*)::int AS n FROM checks').then((r) => {
          done?.();
          resolve(r.rows[0].n);
        }, reject);
      }),
    );
    assert.equal(n, 2);
  });

  it("many interleaved requests for different teams never see each other's rows", async () => {
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        i % 3 === 0
          ? names(a).then((r) => ['a', r])
          : i % 3 === 1
            ? names(b).then((r) => ['b', r])
            : names(null).then((r) => ['sys', r]),
      ),
    );
    for (const [who, r] of results as [string, string[]][])
      assert.deepEqual(r, who === 'a' ? ['in-a'] : who === 'b' ? ['in-b'] : ['in-a', 'in-b'], who);
  });

  it('a failing query leaves the connection usable and correctly scoped', async () => {
    await assert.rejects(inScope(a, () => pool.query('SELECT 1/0')));
    assert.deepEqual(await names(b), ['in-b']);
    await assert.rejects(
      inScope(b, async () => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query('SELECT 1/0');
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          c.release();
        }
      }),
    );
    assert.deepEqual(await names(a), ['in-a']);
    assert.deepEqual(await names(null), ['in-a', 'in-b']);
  });

  it('a team cannot write into another team through a reused connection', async () => {
    await names(b);
    await assert.rejects(
      inScope(a, () =>
        pool.query(
          `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('sneaky','S','http','https://x.test',60,$1)`,
          [b],
        ),
      ),
      /row-level security/,
    );
  });
});

describe('bulkInsert', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('inserts any number of rows in one statement, with nulls, text with quotes and commas, and jsonb', async () => {
    let calls = 0;
    const wrapped = {
      query: (sql: string, p: unknown[]) => {
        calls++;
        return ctx.db.query(sql, p as never[]);
      },
    };
    const run = (
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, test_id, status, org_id) VALUES ('u1','u1',now(),'t','passed',(SELECT id FROM orgs LIMIT 1)) RETURNING org_id, ts`,
      )
    ).rows[0];
    await bulkInsert(
      wrapped,
      'run_requests',
      {
        run_uid: 'text',
        seq: 'int4',
        step: 'text',
        url: 'text',
        method: 'text',
        status: 'int4',
        dns_ms: 'int4',
        req_headers: 'jsonb',
        org_id: 'uuid',
        ts: 'timestamptz',
      },
      Array.from({ length: 2500 }, (_, i) => ({
        run_uid: 'u1',
        seq: i,
        step: i % 3 === 0 ? null : `step "${i}", with {braces} and 'quotes'`,
        url: `https://x.test/${i}?a=1,2`,
        method: 'GET',
        status: 200,
        dns_ms: null,
        req_headers:
          i % 2 ? { 'content-type': 'text/js', note: 'a "quoted", {tricky} value' } : null,
        org_id: run.org_id,
        ts: run.ts,
      })),
    );
    assert.equal(calls, 1, 'one statement');
    const got = await ctx.db.query(
      `SELECT seq, step, url, dns_ms, req_headers FROM run_requests WHERE run_uid = 'u1' ORDER BY seq`,
    );
    assert.equal(got.rowCount, 2500);
    assert.equal(got.rows[3].step, null);
    assert.equal(got.rows[4].step, `step "4", with {braces} and 'quotes'`);
    assert.equal(got.rows[7].url, 'https://x.test/7?a=1,2');
    assert.equal(got.rows[0].dns_ms, null);
    assert.equal(got.rows[0].req_headers, null);
    assert.deepEqual(got.rows[1].req_headers, {
      'content-type': 'text/js',
      note: 'a "quoted", {tricky} value',
    });
  });

  it('fits what a column cannot hold into it, so one odd value never fails the statement for the other rows', async () => {
    await ctx.db.query(`CREATE TABLE odd (n int, t text, i int, r real, d jsonb)`);
    const values = [
      'plain',
      'nul \u0000 inside',
      'half an emoji \ud83d',
      'a backslash and u0000: \\u0000',
      '\ud83d\ude00 whole',
    ];
    await bulkInsert(
      ctx.db,
      'odd',
      { n: 'int4', t: 'text', i: 'int4', r: 'float4', d: 'jsonb' },
      values.map((t, n) => ({
        n,
        t,
        i: [1e300, -1e300, 2.5, Number.NaN, 7][n],
        r: [1e300, -1e300, 1e-300, Number.NaN, 0.1][n],
        d: { [t]: t, n: 1e300 },
      })),
    );
    const got = (await ctx.db.query('SELECT t, i, r, d FROM odd ORDER BY n')).rows;
    const kept = [values[0], 'nul \ufffd inside', 'half an emoji \ufffd', values[3], values[4]];
    assert.deepEqual(
      got.map((g) => g.t),
      kept,
    );
    assert.deepEqual(
      got.map((g) => g.i),
      [2147483647, -2147483648, 3, null, 7],
    );
    assert.deepEqual(
      got.map((g) => g.r),
      [3.4e38, -3.4e38, 0, null, 0.1],
    );
    assert.deepEqual(
      got.map((g) => g.d),
      kept.map((t) => ({ [t]: t, n: 1e300 })),
    );
  });

  it('cuts a text without splitting a character that takes two', () => {
    assert.equal(cut('abc', 5), 'abc');
    assert.equal(cut('abcdef', 3), 'abc');
    assert.equal(cut('ab\ud83d\ude00cd', 3), 'ab');
    assert.equal(cut('ab\ud83d\ude00cd', 4), 'ab\ud83d\ude00');
  });

  it('does nothing for no rows', async () => {
    let calls = 0;
    await bulkInsert(
      {
        query: async () => {
          calls++;
          return undefined;
        },
      },
      'run_steps',
      { run_uid: 'text', step: 'text', ms: 'int4' },
      [],
    );
    assert.equal(calls, 0);
  });
});
