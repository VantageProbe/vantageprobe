import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { AGENT_AUTH, addCheckVia, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { pendingTick } from '../src/pendingeval';
import { scheduleTick } from '../src/scheduler';

/** Results of one request are stored together, in one transaction and with one statement per table, and still each answered on its own. */
describe('storing the results of a request together', () => {
  let ctx: TestCtx;
  const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows;
  /** Leases a job for each of these checks; the order is theirs. */
  const lease = async (slugs: string[]): Promise<number[]> => {
    await q(
      `UPDATE jobs SET status = 'done', finished_at = now() WHERE status IN ('pending', 'leased')`,
    );
    await q(`UPDATE jobs SET scheduled_for = now() - interval '1 hour'`);
    await scheduleTick(ctx.db);
    const got = new Map<string, number>();
    for (;;) {
      const r = await ctx.app.inject({
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      got.set(r.json().check.slug, r.json().job_id);
    }
    return slugs.map((s) => {
      const id = got.get(s);
      assert.ok(id, `a job for ${s}`);
      return id;
    });
  };
  const result = (job_id: number, o: Record<string, unknown> = {}) => ({
    job_id,
    status: 'passed',
    started_at: new Date().toISOString(),
    duration_ms: 90,
    ...o,
  });
  const batch = async (results: unknown[]) => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results/batch',
      headers: AGENT_AUTH,
      payload: { results },
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().results as { job_id: number; status: string; error?: string }[];
  };
  /** Does something and counts the statements matching `what` that it sent to the database. */
  const statements = async <T>(what: RegExp, fn: () => Promise<T>) => {
    let inserts = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: unknown, ...a: unknown[]) {
      if (what.test(String(typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string }).text)))
        inserts++;
      return (original as (...x: unknown[]) => unknown).apply(this, a);
    } as typeof original;
    try {
      return { answers: await fn(), inserts };
    } finally {
      pg.Client.prototype.query = original;
    }
  };
  const names = Array.from({ length: 12 }, (_, i) => `s${i}`);
  before(async () => {
    ctx = await makeApp();
    for (const n of names) await addCheckVia(ctx, { name: n, slug: n });
  });
  after(async () => {
    await ctx.close();
  });

  const full = (job_id: number, started_at = new Date().toISOString()) =>
    result(job_id, {
      started_at,
      status: 'failed',
      raw_status: 'timedOut',
      error: 'it broke',
      retries: 2,
      steps: { dns: 3, connect: 5.6, 'a "quoted", {odd} name': 7, text: 'not a number' },
      navigation: { '/': { ttfbMs: 12.4, loadMs: 300, lcpMs: 250, clsValue: 0.12345 }, '/b': {} },
      network: { requests: 9, failed: [1, 2], httpErrorsTotal: 7, httpErrors: [1] },
      console: { errors: ['x'], pageErrors: [] },
      requests: [
        { url: 'https://example.com/a?b=1', method: 'GET', status: 200, startMs: 1.4, totalMs: 9 },
        { url: 'data:abc', reqHeaders: { cookie: 'a=b' }, step: 'Open' },
      ],
      data: { hops: [{ hop: 1, ip: '203.0.113.1', loss_pct: 0, avg_ms: 1.5 }], bytes: 5 },
      has_artifacts: true,
    });

  it('stores in a batch exactly what a single result stores, in every table', async () => {
    const all = async (id: number) => {
      const uid = `job-${id}`;
      const rows = {
        runs: await q('SELECT * FROM runs WHERE uid = $1', [uid]),
        run_steps: await q('SELECT * FROM run_steps WHERE run_uid = $1 ORDER BY step', [uid]),
        page_perf: await q('SELECT * FROM page_perf WHERE run_uid = $1 ORDER BY page', [uid]),
        hops: await q('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [uid]),
        run_requests: await q('SELECT * FROM run_requests WHERE run_uid = $1 ORDER BY seq', [uid]),
      };
      assert.deepEqual(
        Object.values(rows).map((r) => r.length),
        [1, 3, 2, 1, 2],
      );
      // what is about this run alone
      return JSON.parse(JSON.stringify(rows), (k, v) =>
        ['uid', 'run_id', 'run_uid', 'job_id', 'check_id', 'ts', 'queued_ms', 'clock'].includes(k)
          ? undefined
          : typeof v === 'string'
            ? v.replace(/^s\d+$/, 'slug')
            : v,
      ) as Record<string, unknown[]>;
    };
    const [one, two, three] = await lease(['s0', 's1', 's2']);
    const single = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: full(one),
    });
    assert.equal(single.statusCode, 200, single.body);
    assert.deepEqual(
      (await batch([full(two), full(three)])).map((r) => r.status),
      ['ok', 'ok'],
    );
    const alone = await all(one);
    assert.deepEqual(await all(two), alone);
    assert.deepEqual(await all(three), alone);
    const run = alone.runs[0] as Record<string, unknown>;
    assert.deepEqual(
      [run.status, run.raw_status, run.error, run.retry, run.failed_requests, run.http_errors],
      ['failed', 'timedOut', 'it broke', 2, 2, 7],
    );
  });

  it('takes no more statements for many results than for a few', async () => {
    const count = async (n: number) => {
      const ids = await lease(names.slice(0, n));
      const { answers, inserts } = await statements(
        /INSERT INTO (runs|run_|page_perf|hops|metric_hist)|jobs/,
        () => batch(ids.map((id) => full(id))),
      );
      assert.ok(answers.every((o) => o.status === 'ok'));
      return inserts;
    };
    assert.equal(await count(2), 8); // the jobs twice, runs, four detail tables, the counters
    assert.equal(await count(12), 8);
  });

  it('adds up the counters of several results of one check', async () => {
    const hist = async () =>
      (
        await q(
          `SELECT h.n::int, h.failed::int, h.sum_ms FROM metric_hist h JOIN checks c ON c.id = h.check_id WHERE c.slug = 's3' AND h.measure = 'total'`,
        )
      )[0] ?? { n: 0, failed: 0, sum_ms: 0 };
    const was = await hist();
    // three results of one check at once: an agent that was cut off for a while sends what it kept
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(...(await lease(['s3'])));
      await q(`UPDATE jobs SET status = 'expired' WHERE id = $1`, [ids[i]]);
    }
    const out = await batch(
      ids.map((id, i) =>
        result(id, { duration_ms: 100 * (i + 1), status: i ? 'passed' : 'failed' }),
      ),
    );
    assert.deepEqual(
      out.map((o) => o.status),
      ['ok', 'ok', 'ok'],
    );
    const is = await hist();
    assert.deepEqual([is.n - was.n, is.failed - was.failed, is.sum_ms - was.sum_ms], [3, 1, 600]);
  });

  it('keeps what a database cannot hold as near to it as it can', async () => {
    const [a, b, c] = await lease(['s0', 's1', 's2']);
    const long = 'n'.repeat(9000);
    const out = await batch([
      result(a, {
        status: 'failed',
        error: 'a NUL \u0000 and half an emoji \ud83d',
        steps: { 'nul \u0000': 1e300, [`${long}1`]: 1, [`${long}2`]: 2 },
        navigation: { '/\ud800': { ttfbMs: -1e300, clsValue: 1e200 }, '/null': null },
        data: { text: '\u0000 \udfff', bytes: 1e300, hops: [null, 5, { hop: 1 }, { hop: 1 }] },
      }),
      result(b, {
        requests: [null, 'x', { url: 5, status: 1e99, bytes: 9e15, resHeaders: { a: '\u0000' } }],
        network: { requests: 1e40 },
        steps: [1, 2],
        navigation: 'none',
      }),
      result(c),
    ]);
    assert.deepEqual(
      out.map((o) => [o.status, o.error]),
      [
        ['ok', undefined],
        ['ok', undefined],
        ['ok', undefined],
      ],
    );
    const [run] = await q('SELECT error, extra FROM runs WHERE uid = $1', [`job-${a}`]);
    assert.equal(run.error, 'a NUL \ufffd and half an emoji \ufffd');
    assert.equal(run.extra.data.text, '\ufffd \ufffd');
    const steps = await q('SELECT step, ms FROM run_steps WHERE run_uid = $1 ORDER BY ms', [
      `job-${a}`,
    ]);
    assert.deepEqual(
      steps.map((s) => [s.step.length, s.ms]),
      [
        [500, 1],
        [504, 2],
        [5, 2147483647],
      ],
      'long names are cut and still told apart',
    );
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM hops WHERE run_uid = $1', [`job-${a}`]))[0].n,
      1,
    );
    assert.equal(
      (await q('SELECT request_count FROM runs WHERE uid = $1', [`job-${b}`]))[0].request_count,
      2147483647,
    );
  });

  it('answers a job id that is no id as malformed, not with an error of its own', async () => {
    const out = await batch(
      [1e300, 1.5, -1, 0, '7', null, Number.MAX_SAFE_INTEGER].map((id) => result(id as number)),
    );
    assert.deepEqual(
      out.map((o) => `${o.status} ${o.error}`),
      [...Array(6).fill('invalid job_id required'), 'invalid unknown job'],
    );
  });

  describe('when the database refuses something', () => {
    afterEach(async () => {
      await q('DROP TRIGGER IF EXISTS refuse ON runs');
      await q('DROP TRIGGER IF EXISTS refuse ON run_steps');
      await q('DROP TRIGGER IF EXISTS refuse ON pending_evals');
    });
    /** Makes writing a row of `table` fail with this code when `when` holds for it. */
    const refuse = async (
      table: 'runs' | 'run_steps' | 'pending_evals',
      code: string,
      when: string,
    ) => {
      await q(
        `CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION 'refused by the test' USING ERRCODE = '${code}'; END IF; RETURN NEW; END $$`,
      );
      await q(
        `CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`,
      );
    };
    const stored = async (ids: number[]) =>
      (
        await q(
          `SELECT r.uid, r.status, r.error, (SELECT count(*)::int FROM run_steps s WHERE s.run_uid = r.uid) AS steps, j.status AS job
             FROM jobs j LEFT JOIN runs r ON r.uid = 'job-' || j.id WHERE j.id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], j.id)`,
          [ids],
        )
      ).map((r) => [r.status, r.error, r.steps, r.job]);

    it('keeps the outcome of a run whose details are the problem, and everything of the others', async () => {
      await refuse('run_steps', '22000', `NEW.step = 'boom'`);
      const ids = await lease(names.slice(0, 7));
      const out = await batch(
        ids.map((id, i) =>
          result(id, {
            status: 'failed',
            error: `e${i}`,
            steps: { a: 1, [i === 4 ? 'boom' : 'b']: 2 },
          }),
        ),
      );
      assert.ok(out.every((o) => o.status === 'ok'));
      assert.deepEqual(
        await stored(ids),
        ids.map((_, i) => ['failed', `e${i}`, i === 4 ? 0 : 2, 'done']),
      );
    });

    it('refuses only the run that cannot be stored at all', async () => {
      await refuse('runs', '23514', `NEW.error = 'boom'`);
      const ids = await lease(names.slice(0, 5));
      const out = await batch(
        ids.map((id, i) => result(id, { status: 'failed', error: i === 2 ? 'boom' : 'e' })),
      );
      assert.deepEqual(
        out.map((o) => o.status),
        ['ok', 'ok', 'invalid', 'ok', 'ok'],
      );
      assert.match(out[2].error!, /could not be stored: refused by the test/);
    });

    it('does not store a run without the note that its pictures are still to be compared', async () => {
      await q('UPDATE agents SET browser = true');
      await addCheckVia(ctx, {
        name: 'Shop',
        slug: 'shop',
        type: 'browser',
        cfg_spec: 'a.spec.ts',
        cfg_visual: 'on',
        cfg_visual_set: '1',
      });
      await refuse('pending_evals', '53100', 'true');
      const ids = await lease(['shop']);
      assert.deepEqual(
        (await batch([result(ids[0])])).map((o) => o.status),
        ['retry'],
      );
      assert.deepEqual(await stored(ids), [[null, null, 0, 'leased']]);
      await q('DROP TRIGGER refuse ON pending_evals');
      assert.deepEqual(
        (await batch([result(ids[0])])).map((o) => o.status),
        ['ok'],
      );
      const [held] = await q(`SELECT held, tries FROM pending_evals WHERE uid = $1`, [
        `job-${ids[0]}`,
      ]);
      assert.deepEqual([held.held, held.tries], [true, 0]);
      await q(`DELETE FROM checks WHERE slug = 'shop'`);
    });

    it('asks for everything again when the trouble is the database itself, and takes it then', async () => {
      await refuse('runs', '53100', `NEW.error = 'boom'`); // disk full
      const ids = await lease(names.slice(0, 3));
      const results = ids.map((id, i) =>
        result(id, { status: 'failed', error: i === 1 ? 'boom' : 'e' }),
      );
      assert.deepEqual(
        (await batch(results)).map((o) => o.status),
        ['retry', 'retry', 'retry'],
      );
      assert.deepEqual(
        await stored(ids),
        ids.map(() => [null, null, 0, 'leased']),
        'nothing is half stored',
      );
      const single = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/agent/results',
        headers: AGENT_AUTH,
        payload: results[1],
      });
      assert.equal(single.statusCode, 503);
      await q('DROP TRIGGER refuse ON runs');
      assert.deepEqual(
        (await batch(results)).map((o) => o.status),
        ['ok', 'ok', 'ok'],
      );
    });

    describe('when the alert rules cannot be looked at', () => {
      const original = pg.Client.prototype.query;
      /** Has statements like this one fail, as they do when the database goes away. */
      const failing = (what: RegExp) => {
        pg.Client.prototype.query = function (this: unknown, ...a: unknown[]) {
          const text = String(
            typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string } | undefined)?.text,
          );
          if (what.test(text))
            return Promise.reject(
              Object.assign(new Error('the connection was lost'), { code: '08006' }),
            );
          return (original as (...x: unknown[]) => unknown).apply(this, a);
        } as typeof original;
      };
      const firing = async () =>
        (
          await q(
            `SELECT c.slug FROM alert_state s JOIN checks c ON c.id = s.check_id WHERE s.state = 'firing' ORDER BY c.slug`,
          )
        ).map((r) => r.slug);
      const error = console.error;
      before(async () => {
        console.error = () => {};
        await q(
          `INSERT INTO alert_rules (name, kind, consecutive, org_id) SELECT 'down', 'consecutive_failures', 1, id FROM orgs WHERE slug = 'main'`,
        );
      });
      afterEach(async () => {
        pg.Client.prototype.query = original;
        await q('DELETE FROM alert_state');
        await q('DELETE FROM pending_evals');
      });
      after(async () => {
        console.error = error;
        await q('DELETE FROM alert_rules');
      });

      it('keeps the results, and looks at the rules a minute later', async () => {
        const ids = await lease(names.slice(0, 2));
        failing(/FROM alert_rules/);
        const out = await batch(ids.map((id) => result(id, { status: 'failed', error: 'e' })));
        pg.Client.prototype.query = original;
        assert.deepEqual(
          out.map((o) => o.status),
          ['ok', 'ok'],
        );
        assert.deepEqual(await firing(), []);
        const deps = { db: ctx.db, cfg: ctx.cfg };
        assert.equal(await pendingTick(deps), 0, 'not at once: the database needs a moment');
        await q(`UPDATE pending_evals SET due_at = now()`);
        assert.equal(await pendingTick(deps), 2);
        assert.deepEqual(await firing(), ['s0', 's1']);
        assert.equal((await q('SELECT 1 FROM pending_evals')).length, 0);
      });

      it('has the agent send them again when not even that can be noted, and looks then', async () => {
        const ids = await lease(names.slice(0, 2));
        const results = ids.map((id) => result(id, { status: 'failed', error: 'e' }));
        failing(/FROM alert_rules|INSERT INTO pending_evals/);
        const out = await batch(results);
        pg.Client.prototype.query = original;
        assert.deepEqual(
          out.map((o) => o.status),
          ['retry', 'retry'],
        );
        assert.deepEqual(await firing(), []);
        assert.deepEqual(
          (await stored(ids)).map((r) => [r[0], r[3]]),
          [
            ['failed', 'done'],
            ['failed', 'done'],
          ],
          'they were stored all the same',
        );
        assert.deepEqual(
          (await batch(results)).map((o) => o.status),
          ['ok', 'ok'],
        );
        assert.deepEqual(await firing(), ['s0', 's1']);
        // and once more changes nothing
        const events = async () => (await q('SELECT count(*)::int AS n FROM alert_events'))[0].n;
        const before = await events();
        await batch(results);
        assert.equal(await events(), before);
      });
    });

    it('tries again by itself after a deadlock', async () => {
      await q('CREATE SEQUENCE tries');
      await refuse('runs', '40P01', `nextval('tries') = 1`);
      const ids = await lease(names.slice(0, 3));
      assert.deepEqual(
        (await batch(ids.map((id) => result(id)))).map((o) => o.status),
        ['ok', 'ok', 'ok'],
      );
    });
  });

  it('writes what many agents send at once in a few rounds, each run under its own agent and team', async () => {
    const [team] = await q(
      `INSERT INTO orgs (slug, name) VALUES ('second', 'Second') RETURNING id`,
    );
    const [main] = await q(`SELECT id FROM orgs WHERE slug = 'main'`);
    const [check] = await q(`SELECT id FROM checks WHERE slug = 's5'`);
    const [theirs] = await q(
      `INSERT INTO checks (org_id, slug, name, type, target, interval_seconds, timeout_seconds) VALUES ($1, 'theirs', 'Theirs', 'http', 'https://b.test', 60, 30) RETURNING id`,
      [team.id],
    );
    const agents = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const mine = i % 4 === 3;
        const [a] = await q(
          `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1, 'x', $2, $3) RETURNING id, org_id`,
          [`many-${i}`, sha256(`syn_many_${i}`), mine ? team.id : main.id],
        );
        const [job] = await q(
          `INSERT INTO jobs (check_id, agent_id, status, scheduled_for, leased_at) VALUES ($1, $2, 'leased', now(), now()) RETURNING id::int`,
          [mine ? theirs.id : check.id, a.id],
        );
        return { id: a.id as string, org: a.org_id as string, job: job.id as number, i };
      }),
    );
    // each round takes a moment, so what arrives meanwhile has to wait for the next one
    await q(
      `CREATE OR REPLACE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NULL; END $$`,
    );
    await q(
      `CREATE TRIGGER slowly BEFORE INSERT ON runs FOR EACH STATEMENT EXECUTE FUNCTION slowly()`,
    );
    const { answers, inserts } = await statements(/INSERT INTO runs /, () =>
      Promise.all(
        agents.map((a) =>
          ctx.app.inject({
            method: 'POST',
            url: '/api/v1/agent/results',
            headers: { authorization: `Bearer syn_many_${a.i}` },
            payload: result(a.job, { duration_ms: 100 + a.i }),
          }),
        ),
      ),
    );
    await q('DROP TRIGGER slowly ON runs');
    assert.ok(
      answers.every((r) => r.statusCode === 200),
      answers.map((r) => r.body).join(),
    );
    assert.ok(inserts <= 8, `${inserts} rounds for 16 results of two teams`);
    const rows = await q(
      `SELECT agent_uuid, org_id, duration_ms, maintenance FROM runs WHERE uid = ANY($1) ORDER BY duration_ms`,
      [agents.map((a) => `job-${a.job}`)],
    );
    assert.deepEqual(
      rows.map((r) => [r.agent_uuid, r.org_id, r.duration_ms]),
      agents.map((a) => [a.id, a.org, 100 + a.i]),
    );
    // and nobody can answer the job of another
    const foreign = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: { authorization: 'Bearer syn_many_3' },
      payload: result(agents[0].job),
    });
    assert.equal(foreign.statusCode, 404);
  });

  it('counts a run as maintenance by when it ran, not by when its result arrived', async () => {
    const ids = await lease(['s0', 's1', 's2', 's3']);
    await q(`UPDATE jobs SET leased_at = now() - interval '3 hours' WHERE id = ANY($1::bigint[])`, [
      ids,
    ]);
    const [org] = await q('SELECT org_id AS id FROM checks LIMIT 1');
    await q(
      `INSERT INTO maintenance_windows (org_id, name, starts_at, ends_at, created_by) VALUES ($1, 'was', now() - interval '120 minutes', now() - interval '60 minutes', 't')`,
      [org.id],
    );
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const out = await batch([
      result(ids[0], { started_at: ago(90) }), // inside
      result(ids[1], { started_at: ago(121), duration_ms: 120_000 }), // began before it, ended in it
      result(ids[2], { started_at: ago(150) }), // before
      result(ids[3], { started_at: ago(30) }), // after
    ]);
    assert.ok(out.every((o) => o.status === 'ok'));
    const flags = await q(
      'SELECT maintenance FROM runs WHERE job_id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], job_id)',
      [ids],
    );
    assert.deepEqual(
      flags.map((f) => f.maintenance),
      [true, true, false, false],
    );
    await q('DELETE FROM maintenance_windows');
  });
});
