import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { done, lookAtRules, makeApp, type TestCtx } from './helpers';
import { judge, type Subject } from '../src/alertjudge';
import type { Latest } from '../src/alertrules';
import { settled } from '../src/background';
import type { ScopedPool } from '../src/db';
import { evaluate, pendingTick, picturesCompared } from '../src/pendingeval';

// The rules are looked at for all the results that arrive together, by several servers at the same time, and results do not arrive in the
// order in which they were made. None of that may cost more with every result, start an alert that is over, or keep one that is not.
describe('judging results together', () => {
  let ctx: TestCtx;
  let org = '';
  const checks: string[] = [];
  const agents: string[] = [];
  const sent: { state: string; message: string; check: string }[] = [];
  let n = 0;
  const fetch = async (_u: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };
  const server = (db: ScopedPool = ctx.db) => ({ db, cfg: ctx.cfg, fetch });
  const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows;
  /** Stores a result that was made some seconds ago. */
  const store = async (check: string, agent: string, status: string, secondsAgo = 0) => {
    const uid = `judge-${++n}`;
    await q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms, error)
       SELECT $1, $1, now() - make_interval(secs => $6), $2, $3, a.id, a.name, 'x', $5, 100, CASE WHEN $5 = 'failed' THEN 'connection refused' END FROM agents a WHERE a.id = $4`,
      [uid, check, org, agent, status, secondsAgo],
    );
    return uid;
  };
  const rule = async (name: string, fields: Record<string, unknown>) => {
    const f = { kind: 'consecutive_failures', threshold: 0, consecutive: 1, ...fields };
    const keys = Object.keys(f);
    return (
      await q(
        `INSERT INTO alert_rules (name, org_id, channel_id, ${keys.join(', ')}) VALUES ($1, $2, (SELECT id FROM alert_channels LIMIT 1), ${keys.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING id`,
        [name, org, ...Object.values(f)],
      )
    )[0].id as string;
  };
  const states = async (check: string) =>
    (await q(`SELECT state FROM alert_state WHERE check_id = $1`, [check])).map((r) => r.state);
  const events = async (check: string) =>
    (
      await q(`SELECT state, delivered FROM alert_events WHERE check_id = $1 ORDER BY id`, [check])
    ).map((r) => `${r.state} ${r.delivered}`);
  const said = (status: string): Latest => ({
    status,
    duration_ms: 100,
    dest_loss_pct: null,
    error: status === 'failed' ? 'connection refused' : null,
    data: null,
  });
  /** Has results judged, and counts what was asked of the database for it. */
  const cost = async (subjects: Subject[]) => {
    let statements = 0;
    const db = new Proxy(ctx.db, {
      get(t, k, r) {
        if (k !== 'query') return Reflect.get(t, k, r);
        return (...a: unknown[]) => {
          statements++;
          return (t.query as (...x: unknown[]) => unknown)(...a);
        };
      },
    });
    assert.equal((await judge(server(db), org, subjects)).size, 0);
    return statements;
  };

  before(async () => {
    ctx = await makeApp();
    org = (await q(`SELECT id FROM orgs WHERE slug = 'main'`))[0].id;
    await q(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook', 'webhook', 'https://hooks.example.com/x', $1)`,
      [org],
    );
    for (const r of await q(
      `INSERT INTO checks (org_id, name, slug, type, target, interval_seconds, timeout_seconds, all_agents, enabled)
       SELECT $1, 'Check ' || i, 'c' || i, 'http', 'https://c.test', 60, 30, true, true FROM generate_series(1, 40) i RETURNING id`,
      [org],
    ))
      checks.push(r.id);
    for (const r of await q(
      `INSERT INTO agents (name, site, token_hash, enabled, org_id) SELECT 'agent-' || i, 'site-' || i, 'x' || i, true, $1 FROM generate_series(1, 3) i RETURNING id`,
      [org],
    ))
      agents.push(r.id);
  });
  afterEach(async () => {
    await settled();
    for (const t of [
      'alert_outbox',
      'alert_events',
      'alert_state',
      'alert_rules',
      'pending_evals',
      'runs',
      'run_latest',
    ])
      await q(`DELETE FROM ${t}`);
    sent.length = 0;
  });
  after(async () => {
    await ctx.close();
  });

  it('reads three things when all is well, however many results and rules there are', async () => {
    await rule('down', {});
    await rule('down in two places', { min_agents: 2 });
    await rule('slow', { kind: 'duration_over_ms', threshold: 5000 });
    await rule('loss', { kind: 'dest_loss_over_pct', threshold: 5 });
    await rule('silent', { kind: 'no_data' });
    const all = checks.flatMap((checkId) =>
      agents.map((agentId): Subject => ({ checkId, agentId, latest: said('passed') })),
    );
    assert.equal(await cost(all.slice(0, 1)), 3);
    assert.equal(await cost(all), 3);
  });

  it('asks no more of the database for forty checks in trouble than for one', async () => {
    await rule('down twice', { consecutive: 2 });
    await rule('down in two places', { min_agents: 2, consecutive: 2 });
    for (const c of checks) await store(c, agents[0], 'failed');
    const all = checks.map(
      (checkId): Subject => ({ checkId, agentId: agents[0], latest: said('failed') }),
    );
    const one = await cost(all.slice(0, 1));
    assert.equal(await cost(all), one);
    assert.ok(one <= 6, `${one} statements`);
    assert.equal(sent.length, 0, 'once is not twice');
  });

  it('starts and ends the alerts of many checks, and tells of each', async () => {
    await rule('down', {});
    for (const c of checks) await store(c, agents[0], 'failed');
    const all = checks.map((checkId): Subject => ({ checkId, agentId: agents[0] }));
    assert.equal((await done(judge(server(), org, all))).size, 0);
    assert.equal(sent.length, 40);
    assert.equal(new Set(sent.map((s) => s.check)).size, 40);
    assert.ok(sent.every((s) => s.state === 'firing' && /Connection refused\./.test(s.message)));
    sent.length = 0;
    for (const c of checks) await store(c, agents[0], 'passed');
    await done(judge(server(), org, all));
    assert.equal(sent.length, 40);
    assert.ok(sent.every((s) => s.state === 'ok'));
    assert.deepEqual(await events(checks[0]), ['firing true', 'ok true']);
  });

  it('goes by when results were made: one that arrives late neither ends an alert nor starts one', async () => {
    await rule('down', {});
    const [c, a] = [checks[0], agents[0]];
    await store(c, a, 'failed', 10);
    await lookAtRules(server(), c, a);
    assert.equal(sent.length, 1);
    await store(c, a, 'passed', 300); // from before the failure, kept by the agent while it could not reach the server
    await lookAtRules(server(), c, a);
    assert.deepEqual(await states(c), ['firing']);
    assert.equal(sent.length, 1);

    await store(c, a, 'passed', 0);
    await lookAtRules(server(), c, a);
    await store(c, a, 'failed', 120); // over by now
    await lookAtRules(server(), c, a);
    assert.deepEqual(await states(c), ['ok']);
    assert.deepEqual(
      sent.map((s) => s.state),
      ['firing', 'ok'],
    );
  });

  it('ends an alert that was already over when another server started it', async () => {
    await rule('down', {});
    const [c, a] = [checks[1], agents[0]];
    await store(c, a, 'failed', 5);
    // the slow server has read the failure, and is held up before it writes the alert
    let go = () => {};
    const held = new Promise<void>((x) => (go = x));
    let atTheGate = () => {};
    const reached = new Promise<void>((x) => (atTheGate = x));
    let first = true;
    const slow = new Proxy(ctx.db, {
      get(t, k, r) {
        if (k !== 'connect') return Reflect.get(t, k, r);
        return async () => {
          if (first) {
            first = false;
            atTheGate();
            await held;
          }
          return t.connect();
        };
      },
    });
    const late = judge(server(slow), org, [{ checkId: c, agentId: a }]);
    await reached;
    // meanwhile the check recovers, and the other server finds nothing to end
    await store(c, a, 'passed');
    await lookAtRules(server(), c, a);
    assert.deepEqual(await states(c), []);
    go();
    await done(late);
    assert.deepEqual(await states(c), ['ok'], 'it looked again after its change');
    assert.deepEqual(
      sent.map((s) => s.state),
      ['firing', 'ok'],
      'in this order',
    );
  });

  it('looks at the other checks when one makes trouble, and comes back to that one later', async () => {
    await rule('down', {});
    await q(`CREATE FUNCTION refuse_it() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
               IF NEW.check_id = '${checks[2]}' THEN RAISE EXCEPTION 'refused by the test' USING ERRCODE = '23514'; END IF; RETURN NEW; END $f$`);
    await q(
      `CREATE TRIGGER refuse_it BEFORE INSERT ON alert_state FOR EACH ROW EXECUTE FUNCTION refuse_it()`,
    );
    const runs = [];
    for (const checkId of checks.slice(0, 5))
      runs.push({ uid: await store(checkId, agents[0], 'failed'), checkId, agentId: agents[0] });
    await done(evaluate(server(), org, runs));
    assert.equal(sent.length, 4);
    const [waiting, ...rest] = await q(`SELECT uid, check_id, held, tries FROM pending_evals`);
    assert.equal(rest.length, 0);
    assert.deepEqual(
      [waiting.uid, waiting.check_id, waiting.held, waiting.tries],
      [runs[2].uid, checks[2], false, 0],
    );
    assert.equal(await done(pendingTick(server())), 0, 'not at once');
    const due = () => q(`UPDATE pending_evals SET due_at = now()`);
    await due();
    assert.equal(await done(pendingTick(server())), 1);
    assert.equal((await q(`SELECT tries FROM pending_evals`))[0].tries, 1, 'still in the way');
    await q(`DROP TRIGGER refuse_it ON alert_state`);
    await due();
    assert.equal(await done(pendingTick(server())), 1);
    assert.deepEqual(await states(checks[2]), ['firing']);
    assert.equal(sent.length, 5);
    assert.equal((await q(`SELECT 1 FROM pending_evals`)).length, 0);
  });

  it('gives up on a run it could never look at, and says so', async () => {
    await rule('down', {});
    const uid = await store(checks[3], agents[0], 'failed');
    await q(
      `INSERT INTO pending_evals (uid, check_id, agent_uuid, due_at, held, tries) VALUES ($1, $2, $3, now(), false, 9)`,
      [uid, checks[3], agents[0]],
    );
    const broken = new Proxy(ctx.db, {
      get(t, k, r) {
        if (k !== 'query') return Reflect.get(t, k, r);
        return (sql: string, ...rest: unknown[]) =>
          /FROM alert_rules WHERE org_id/.test(sql)
            ? Promise.reject(new Error('no answer'))
            : (t.query as (...x: unknown[]) => unknown)(sql, ...rest);
      },
    });
    const logged: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => void logged.push(a.join(' '));
    try {
      assert.equal(await done(pendingTick(server(broken))), 1);
    } finally {
      console.error = error;
    }
    assert.ok(
      logged.some((l) => /1 run\(s\) were never looked at/.test(l)),
      logged.join('\n'),
    );
    assert.equal((await q(`SELECT 1 FROM pending_evals`)).length, 0);
  });

  describe('when several locations have to agree', () => {
    const [x, y, z] = [0, 1, 2];
    const c = () => checks[10];
    /** A result of one location comes in, and the rules are looked at. */
    const report = async (agent: number, status: string) => {
      const uid = await store(c(), agents[agent], status);
      await lookAtRules(server(), c(), agents[agent]);
      return uid;
    };
    const quorum = () => rule('down in two places', { min_agents: 2 });

    it('counts a location that was renamed once', async () => {
      await quorum();
      for (const a of [x, y, z]) await report(a, 'passed');
      await q(`UPDATE agents SET name = 'agent-1b' WHERE id = $1`, [agents[x]]);
      await report(x, 'failed');
      assert.equal(sent.length, 0);
      await report(y, 'failed');
      assert.equal(sent.length, 1);
      assert.match(sent[0].message, /from 2 of 3 locations \(agent-1b, agent-2\)/);
      await q(`UPDATE agents SET name = 'agent-1' WHERE id = $1`, [agents[x]]);
    });

    it('does not count a location that is being worked on, until that is over', async () => {
      await quorum();
      await q(
        `INSERT INTO maintenance_windows (name, agent_id, starts_at, ends_at, created_by, org_id) VALUES ('new rack', $1, now() - interval '1 hour', now() + interval '1 hour', 't', $2)`,
        [agents[x], org],
      );
      await report(x, 'failed');
      await report(y, 'failed');
      assert.equal(sent.length, 0);
      await q(`DELETE FROM maintenance_windows`);
      await report(y, 'failed');
      assert.equal(sent.length, 1);
    });

    it('does not take silence for recovery', async () => {
      await quorum();
      await report(x, 'failed');
      await report(y, 'failed');
      assert.equal(sent.length, 1);
      // y stops reporting: what it said last is too old to count, and x alone still fails
      await q(`UPDATE run_latest SET ts = ts - interval '2 hours' WHERE agent_uuid = $1`, [
        agents[y],
      ]);
      await q(`UPDATE runs SET ts = ts - interval '2 hours' WHERE agent_uuid = $1`, [agents[y]]);
      await report(x, 'failed');
      assert.deepEqual(await states(c()), ['firing']);
      // then nobody reports at all
      await q(`UPDATE run_latest SET ts = ts - interval '2 hours'`);
      await lookAtRules(server(), c(), agents[x]);
      assert.deepEqual(await states(c()), ['firing']);
      // and the first one back says that it is fine
      await report(z, 'passed');
      assert.deepEqual(await states(c()), ['ok']);
      assert.match(sent[1].message, /: no location sees it any more\. It lasted/);
    });

    it('does not end before the pictures of a passed run have been compared', async () => {
      await quorum();
      await report(x, 'failed');
      await report(y, 'failed');
      const uid = await store(c(), agents[y], 'passed');
      await q(`INSERT INTO pending_evals (uid, check_id, agent_uuid) VALUES ($1, $2, $3)`, [
        uid,
        c(),
        agents[y],
      ]);
      await lookAtRules(server(), c(), agents[x]);
      assert.deepEqual(await states(c()), ['firing'], 'the run before it counts until then');
      await done(picturesCompared(server(), org, uid, null));
      assert.deepEqual(await states(c()), ['ok']);
    });

    it('asks each location for as many failures in a row as the rule says', async () => {
      await rule('down twice in two places', { min_agents: 2, consecutive: 2 });
      await store(c(), agents[x], 'failed', 60);
      await store(c(), agents[y], 'passed', 60);
      await report(x, 'failed');
      await report(y, 'failed');
      assert.equal(sent.length, 0, 'y has failed once');
      await report(y, 'failed');
      assert.equal(sent.length, 1);
    });

    it('has nothing to say about a job that calls in: it has no locations', async () => {
      await quorum();
      await q(`UPDATE checks SET type = 'heartbeat' WHERE id = $1`, [c()]);
      await report(x, 'failed');
      await report(y, 'failed');
      assert.equal(sent.length, 0);
      await q(`UPDATE checks SET type = 'http' WHERE id = $1`, [c()]);
    });
  });

  describe('when the network path of a run is still to come', () => {
    const [x, y] = [0, 1];
    const c = () => checks[12];
    /** What a run says of the network, or nothing yet. */
    const lossOf = async (uid: string, loss: number | null, data: object = {}) =>
      q(
        `UPDATE runs SET dest_loss_pct = $2, path_pending = NULLIF($3, false), extra = jsonb_build_object('data', $4::jsonb) WHERE uid = $1`,
        [uid, loss, loss === null, JSON.stringify(data)],
      );
    /** An agent reports a run, and the rules are looked at: with this loss, or without its path. */
    const report = async (
      agent: number,
      loss: number | null,
      o: { status?: string; age?: number; data?: object } = {},
    ) => {
      const uid = await store(c(), agents[agent], o.status ?? 'passed', o.age);
      await lossOf(uid, loss, o.data);
      await lookAtRules(server(), c(), agents[agent]);
      return uid;
    };
    /** Its path arrives. */
    const arrive = async (uid: string, agent: number, loss: number, data?: object) => {
      await lossOf(uid, loss, data);
      await lookAtRules(server(), c(), agents[agent]);
    };
    const told = () => sent.map((s) => s.state);
    const lossy = (o: object = {}) =>
      rule('loss on the way', { kind: 'dest_loss_over_pct', threshold: 20, ...o });

    it('does not wait with an alert that the path says nothing about', async () => {
      await rule('down', {});
      await rule('slow', { kind: 'duration_over_ms', threshold: 50 });
      await report(x, null, { status: 'failed' });
      assert.deepEqual(told(), ['firing', 'firing']);
    });

    it('neither ends an alert about the path nor starts one before it is there', async () => {
      await lossy();
      const first = await report(x, null);
      assert.deepEqual(told(), []);
      await arrive(first, x, 60);
      assert.deepEqual(told(), ['firing']);
      const next = await report(x, null);
      assert.deepEqual(told(), ['firing'], 'the run before it says how the way is');
      await arrive(next, x, 60);
      assert.deepEqual(told(), ['firing'], 'and it is still one alert');
      await arrive(await report(x, null), x, 0);
      assert.deepEqual(told(), ['firing', 'ok']);
    });

    it('counts the runs that have their path when a rule asks for several in a row', async () => {
      await lossy({ consecutive: 3 });
      await report(x, 60, { age: 90 });
      await report(x, 60, { age: 60 });
      const last = await report(x, null);
      assert.deepEqual(told(), [], 'twice is not three times');
      await arrive(last, x, 60);
      assert.deepEqual(told(), ['firing']);
    });

    it('does not wait for a path that is not coming any more', async () => {
      await lossy();
      await report(x, 60, { age: 400 });
      const lost = await report(x, null, { age: 170 });
      assert.deepEqual(told(), ['firing'], 'it could still come');
      await q(`UPDATE runs SET ts = ts - interval '1 minute' WHERE uid = $1`, [lost]);
      await lookAtRules(server(), c(), agents[x]);
      assert.deepEqual(told(), ['firing', 'ok'], 'the newest result shows no loss');
    });

    it('goes by a number the run has already', async () => {
      await lossy();
      await rule('far', { kind: 'hop_count_over', threshold: 10 });
      await rule('proxy', { kind: 'proxy_latency_over_ms', threshold: 100 });
      // a ping measures its loss itself; the path is there, and the proxy still being measured
      const uid = await store(c(), agents[x], 'passed');
      await q(
        `UPDATE runs SET dest_loss_pct = 60, path_pending = true, extra = '{"data": {"hop_count": 14, "proxy": {"used": true}}}' WHERE uid = $1`,
        [uid],
      );
      await lookAtRules(server(), c(), agents[x]);
      assert.deepEqual(told(), ['firing', 'firing']);
      await arrive(uid, x, 60, {
        hop_count: 14,
        proxy: { used: true, sent: 10, received: 10, avg_ms: 250 },
      });
      assert.deepEqual(told(), ['firing', 'firing', 'firing']);
      assert.match(sent[2].message, /average latency to the proxy over 100 ms \(now 250 ms\)/);
      const next = await report(x, null, { data: { proxy: { used: true } } });
      assert.deepEqual(
        told(),
        ['firing', 'firing', 'firing'],
        'none of them ends without the numbers',
      );
      await arrive(next, x, 0, {
        hop_count: 9,
        proxy: { used: true, sent: 10, received: 10, avg_ms: 5 },
      });
      assert.deepEqual(told().slice(3), ['ok', 'ok', 'ok']);
    });

    it('counts what a location said before, when several have to agree', async () => {
      await lossy({ min_agents: 2 });
      await rule('far in two places', { kind: 'hop_count_over', threshold: 10, min_agents: 2 });
      const far = { hop_count: 14 };
      await report(x, 60, { data: far });
      await report(y, 60, { data: far });
      assert.deepEqual(told(), ['firing', 'firing']);
      const next = await report(x, null);
      assert.deepEqual(told(), ['firing', 'firing']);
      await arrive(next, x, 0, { hop_count: 9 });
      assert.deepEqual(told(), ['firing', 'firing', 'ok', 'ok']);
      assert.match(sent[2].message, /only 1 of 2 locations still sees it \(agent-2\)/);
    });
  });

  it('leaves out runs started by hand', async () => {
    await rule('down', {});
    await store(checks[4], agents[0], 'passed', 5);
    const uid = await store(checks[4], agents[0], 'failed');
    await q(`UPDATE runs SET manual = true WHERE uid = $1`, [uid]);
    await lookAtRules(server(), checks[4], agents[0]);
    assert.deepEqual(await states(checks[4]), []);
  });

  it('starts nothing on a check that was paused or a rule that was deleted while it was looking', async () => {
    const id = await rule('down', {});
    const [c, a] = [checks[5], agents[0]];
    await store(c, a, 'failed');
    // the change comes in between reading and writing
    const between = (change: string, p: unknown[]) => {
      let first = true;
      return new Proxy(ctx.db, {
        get(t, k, r) {
          if (k !== 'connect') return Reflect.get(t, k, r);
          return async () => {
            if (first) await t.query(change, p);
            first = false;
            return t.connect();
          };
        },
      });
    };
    await lookAtRules(
      server(between('UPDATE checks SET enabled = false WHERE id = $1', [c])),
      c,
      a,
    );
    assert.deepEqual(await states(c), []);
    await q('UPDATE checks SET enabled = true WHERE id = $1', [c]);
    await lookAtRules(server(between('DELETE FROM alert_rules WHERE id = $1', [id])), c, a);
    assert.deepEqual(await states(c), []);
    assert.equal(sent.length, 0);
  });
});
