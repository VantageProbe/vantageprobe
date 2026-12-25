import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { sha256 } from '../src/auth';
import { BusyError, Coalescer } from '../src/coalesce';
import { Q } from '../src/db';
import { wantedByOlder, wantedOf } from '../src/leasing';
import { Listener } from '../src/listener';
import { expireTick, scheduleTick } from '../src/scheduler';
import { JobWake } from '../src/wake';
import { fakeDns, makeApp, TEST_DB, type TestCtx, up } from './helpers';

interface Job {
  job_id: number;
  manual?: true;
  check: { slug: string; type: string; target: string; config: Record<string, unknown> };
}

describe('what an agent asks for', () => {
  const id = '6f1a2b3c-0000-4000-8000-000000000001';
  it('is a number of jobs for each lane', () => {
    assert.deepEqual(wantedOf({ wait: 25, room: { check: 18, manual: 2 } }), {
      wait: 25,
      room: { check: 18, browser: 0, manual: 2, most: 20 },
      many: true,
    });
  });
  it('is one job of anything for an agent from before', () => {
    const one = { check: 1, browser: 1, manual: 1, most: 1 };
    assert.deepEqual(wantedByOlder({ wait: '25' }), { wait: 25, room: one, many: false });
    assert.deepEqual(wantedByOlder({ browser: '0' }).room, { ...one, browser: 0 });
    assert.deepEqual(wantedByOlder({ only: 'browser' }).room, { ...one, check: 0 });
  });
  it('comes with what it has, when an answer was lost', () => {
    const { lost } = wantedOf({ lost: ['check', 'manual'], held: [4, 5], recordings: [id] });
    assert.deepEqual(
      { ...lost, question: undefined },
      { lanes: ['check', 'manual'], held: [4, 5], recordings: [id], question: undefined },
    );
    assert.deepEqual(wantedOf({ lost: ['browser'] }).lost?.held, []);
    assert.notEqual(lost?.question, wantedOf({ lost: ['check'] }).lost?.question);
  });
  it('is never more than one answer holds, and nothing when it makes no sense', () => {
    assert.deepEqual(wantedOf({ wait: 900, room: { check: 5000, manual: 20, browser: 1 } }), {
      wait: 30,
      room: { check: 100, browser: 1, manual: 20, most: 100 },
      many: true,
    });
    const nothing = { check: 0, browser: 0, manual: 0, most: 0 };
    for (const body of [undefined, null, 'x', 7, [], [1], { room: 'x' }, { room: [3] }])
      assert.deepEqual(wantedOf(body), { wait: 0, room: nothing, many: true });
    const odd = wantedOf({
      wait: 'soon',
      room: { check: -3, manual: {}, browser: 1.9 },
      lost: ['; drop', 'check', null],
      held: ['x', -1.5, null, 3, 1e300],
      recordings: ['x', 4, id],
    });
    assert.deepEqual([odd.wait, odd.room], [0, { ...nothing, browser: 1, most: 1 }]);
    assert.deepEqual(
      [odd.lost?.lanes, odd.lost?.held, odd.lost?.recordings],
      [['check'], [3], [id]],
    );
    assert.equal(wantedOf({ lost: 'check' }).lost, undefined);
  });
});

/** What an agent sends when it asks for jobs. */
interface Question {
  wait?: number;
  room: { check?: number; browser?: number; manual?: number };
  lost?: string[];
  held?: number[];
  recordings?: string[];
}
const NEXT = '/api/v1/agent/jobs/next';
/** How many checks, browser tests and tests by hand there is room for. */
const room = (check: number, browser = 0, manual = 0): Question => ({
  room: { check, browser, manual },
});

describe('handing out jobs', () => {
  let ctx: TestCtx;
  let base = '';
  let org = '';
  let other = '';
  const agents: Record<string, string> = {};
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);

  const auth = (agent: string) => ({ authorization: `Bearer tok-${agent}` });
  const put = (agent: string, question = room(20, 1, 5)) =>
    ctx.app.inject({ method: 'POST', url: NEXT, headers: auth(agent), payload: { ...question } });
  const ask = async (agent: string, question?: Question): Promise<Job[]> => {
    const r = await put(agent, question);
    if (r.statusCode === 204) return [];
    assert.equal(r.statusCode, 200, r.body);
    return r.json().jobs;
  };
  /** What an agent from before is answered. */
  const older = (agent: string, query = '') =>
    ctx.app.inject({ method: 'GET', url: `${NEXT}?wait=0${query}`, headers: auth(agent) });
  const slugs = (jobs: Job[]) => jobs.map((j) => j.check.slug);

  const addAgent = async (name: string, team: string, site = 'hq') => {
    agents[name] = (
      await q(
        `INSERT INTO agents (name, site, token_hash, org_id, browser, last_seen) VALUES ($1, $2, $3, $4, true, now()) RETURNING id`,
        [name, site, sha256(`tok-${name}`), team],
      )
    ).rows[0].id;
  };
  /** Checks that no schedule touches (they are paused), so the only jobs are the ones a test queues. */
  const addChecks = async (slugs: string[], team: string, type = 'http') =>
    q(
      `INSERT INTO checks (slug, name, type, target, interval_seconds, timeout_seconds, org_id, enabled)
       SELECT s, s, $2, 'https://' || s || '.example.com', 60, 30, $3, false FROM unnest($1::text[]) s`,
      [slugs, type, team],
    );
  /** Queues these checks for an agent, the first one having waited longest. */
  const queue = async (agent: string, slugs: string[], manual = false) =>
    (
      await q(
        `INSERT INTO jobs (check_id, agent_id, manual, scheduled_for)
         SELECT c.id, $2, $3, now() - make_interval(secs => 60 - s.n) FROM unnest($1::text[]) WITH ORDINALITY AS s (slug, n)
           JOIN checks c ON c.slug = s.slug ORDER BY s.n RETURNING id`,
        [slugs, agents[agent], manual],
      )
    ).rows.map((r) => Number(r.id));
  const status = async (id: number) =>
    (await q('SELECT status FROM jobs WHERE id = $1', [id])).rows[0].status;
  const waiting = async (agent: string) =>
    Number(
      (
        await q(`SELECT count(*) FROM jobs WHERE agent_id = $1 AND status = 'pending'`, [
          agents[agent],
        ])
      ).rows[0].count,
    );
  /** Runs `fn` while `look` sees every statement the server sends, and may send another in its place. */
  const intercept = async <T>(look: (sql: string) => string | void, fn: () => Promise<T>) => {
    const send = Client.prototype.query;
    const spy = mock.method(Client.prototype, 'query', function (this: Client, ...a: unknown[]) {
      const s = a[0] as string | { text?: string };
      const instead = look(typeof s === 'string' ? s : (s.text ?? ''));
      return Reflect.apply(send, this, instead ? [instead] : a);
    });
    try {
      return await fn();
    } finally {
      spy.mock.restore();
    }
  };
  /** Reading the checks of the jobs that were taken fails. */
  const failing = <T>(fn: () => Promise<T>) =>
    intercept((sql) => (/FROM checks WHERE id = ANY/.test(sql) ? 'SELECT 1/0' : undefined), fn);

  const many = Array.from({ length: 12 }, (_, i) => `c${i + 1}`);
  before(async () => {
    ctx = await makeApp();
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    other = (await q(`INSERT INTO orgs (slug, name) VALUES ('other', 'Other') RETURNING id`))
      .rows[0].id;
    await addAgent('a1', org);
    await addAgent('a2', org);
    await addAgent('b1', other);
    await addChecks(many, org);
    await addChecks(['shop', 'login'], org, 'browser');
    await addChecks(['theirs'], other);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
  });
  beforeEach(() => q('DELETE FROM jobs'));
  after(() => ctx.close());

  it('says of each queued job which team it is and which lane it waits in, whoever queued it', async () => {
    await queue('a1', ['c1', 'shop']);
    await queue('a1', ['c1', 'login'], true);
    const { rows } = await q(
      `SELECT c.slug, j.manual, j.lane, j.org_id = c.org_id AS placed FROM jobs j JOIN checks c ON c.id = j.check_id ORDER BY j.id`,
    );
    assert.deepEqual(rows, [
      { slug: 'c1', manual: false, lane: 'check', placed: true },
      { slug: 'shop', manual: false, lane: 'browser', placed: true },
      { slug: 'c1', manual: true, lane: 'manual', placed: true },
      { slug: 'login', manual: true, lane: 'browser', placed: true },
    ]);
    await q('DELETE FROM jobs');
    await q(`UPDATE checks SET enabled = true, all_agents = true WHERE slug IN ('c1', 'shop')`);
    await scheduleTick(ctx.db);
    const planned = await q(
      `SELECT DISTINCT c.slug, j.lane FROM jobs j JOIN checks c ON c.id = j.check_id WHERE j.org_id = c.org_id ORDER BY 1`,
    );
    await q(`UPDATE checks SET enabled = false WHERE slug IN ('c1', 'shop')`);
    assert.deepEqual(planned.rows, [
      { slug: 'c1', lane: 'check' },
      { slug: 'shop', lane: 'browser' },
    ]);
  });

  it('gives an agent what it has room for in each lane: a person first, then what waited longest', async () => {
    await queue('a1', ['c1', 'c2', 'c3', 'c4', 'c5', 'shop', 'login']);
    await queue('a1', ['c9', 'c8'], true);
    const got = await ask('a1', room(3, 1, 5));
    assert.deepEqual(slugs(got), ['c9', 'c8', 'c1', 'c2', 'c3', 'shop']);
    assert.deepEqual(
      got.map((j) => j.manual ?? false),
      [true, true, false, false, false, false],
    );
    assert.equal(got[2].check.target, 'https://c1.example.com');
    assert.equal(await waiting('a1'), 3);
    assert.deepEqual(slugs(await ask('a1', room(0, 0, 2))), []);
    assert.deepEqual(slugs(await ask('a1', room(5, 0, 2))), ['c4', 'c5']);
    assert.deepEqual(slugs(await ask('a1', room(0, 1))), ['login']);
  });

  it('gives an agent from before one job at a time', async () => {
    await queue('a1', ['shop', 'c1', 'c2']);
    const next = async (query?: string) => ((await older('a1', query)).json() as Job).check.slug;
    assert.equal(await next('&browser=0'), 'c1');
    assert.equal(await next('&only=browser'), 'shop');
    assert.equal(await next(), 'c2');
    assert.equal((await older('a1')).statusCode, 204);
  });

  it('answers all the agents of a team with the statements it takes for one', async () => {
    for (let i = 1; i <= 40; i++) if (!agents[`m${i}`]) await addAgent(`m${i}`, org);
    const all = Array.from({ length: 40 }, (_, i) => `m${i + 1}`);
    await queue('m1', many);
    await ask('m1'); // so that what is read once has been
    await q('DELETE FROM jobs');
    await queue('m1', many.slice(0, 5));
    let forOne = 0;
    await intercept(
      () => void forOne++,
      () => ask('m1'),
    );
    await q('DELETE FROM jobs');
    for (const a of all) await queue(a, many.slice(0, 5));
    let forAll = 0;
    const got = await intercept(
      () => void forAll++,
      () => Promise.all(all.map((a) => ask(a))),
    );
    for (const jobs of got) assert.deepEqual(slugs(jobs), many.slice(0, 5));
    assert.equal(new Set(got.flat().map((j) => j.job_id)).size, 200);
    // the first few go at once, the rest together: two rounds may be going at a time
    assert.ok(forAll <= 5 * forOne, `${forAll} statements for 40 agents, ${forOne} for one`);
  });

  it('hands every job out once, however often an agent asks at the same time', async () => {
    const ids = [
      ...(await queue('a1', many)),
      ...(await queue('a1', many, true)),
      ...(await queue('a1', ['shop', 'login'])),
    ];
    const got = await Promise.all(
      Array.from({ length: 12 }, (_, i) => ask('a1', room(1 + (i % 3), i % 2, 2))),
    );
    got.push(await ask('a1', room(20, 5, 20)));
    const all = got.flat().map((j) => j.job_id);
    assert.equal(new Set(all).size, all.length, 'none twice');
    assert.deepEqual([...all].sort(), [...ids].sort(), 'and none left behind');
    got.slice(0, 12).forEach((jobs, i) => {
      assert.ok(jobs.length <= 1 + (i % 3) + (i % 2) + 2, 'never more than there was room for');
    });
  });

  it('keeps teams apart', async () => {
    await queue('a1', ['c1', 'c2']);
    await queue('b1', ['theirs']);
    const [mine, theirs] = await Promise.all([ask('a1'), ask('b1')]);
    assert.deepEqual([slugs(mine), slugs(theirs)], [['c1', 'c2'], ['theirs']]);
  });

  it('does not let a check whose settings cannot be read hold up the others', async () => {
    await addChecks(['deep'], org);
    await q(
      `UPDATE checks SET config = ('{"a":' || repeat('[', 6000) || repeat(']', 6000) || '}')::jsonb WHERE slug = 'deep'`,
    );
    const [bad, good] = await queue('a1', ['deep', 'c1']);
    const said = mock.method(console, 'error', () => undefined);
    try {
      assert.deepEqual(slugs(await ask('a1')), ['c1']);
      assert.match(String(said.mock.calls[0]?.arguments[0]), /^deep was not run: its settings/);
    } finally {
      said.mock.restore();
      await q(`DELETE FROM checks WHERE slug = 'deep'`);
    }
    assert.equal(await status(good), 'leased');
    assert.equal((await q('SELECT 1 FROM jobs WHERE id = $1', [bad])).rowCount, 0);
  });

  it('takes nothing when anything goes wrong on the way', async () => {
    const [id] = await queue('a1', ['c1']);
    const r = await failing(() => put('a1'));
    assert.equal(r.statusCode, 500);
    assert.equal(await status(id), 'pending');
    assert.deepEqual(slugs(await ask('a1')), ['c1']);
  });

  it('says that an agent is there, but not with every question', async () => {
    const age = async () =>
      Number(
        (
          await q('SELECT extract(epoch FROM now() - last_seen) AS s FROM agents WHERE id = $1', [
            agents.a1,
          ])
        ).rows[0].s,
      );
    const seen = (s: number) =>
      q('UPDATE agents SET last_seen = now() - make_interval(secs => $2) WHERE id = $1', [
        agents.a1,
        s,
      ]);
    await seen(5);
    await ask('a1');
    assert.ok((await age()) >= 5, 'heard of a moment ago: nothing is written');
    await seen(30);
    await ask('a1');
    assert.ok((await age()) < 5);
    await q('UPDATE agents SET last_seen = NULL WHERE id = $1', [agents.a1]);
    await ask('a1');
    assert.ok((await age()) < 5);
  });

  it('turns an agent away with "later" when too much is waiting', async () => {
    const full = mock.method(Coalescer.prototype, 'add', () =>
      Promise.reject(new BusyError('too much is waiting already')),
    );
    const r = await put('a1').finally(() => full.mock.restore());
    assert.equal(r.statusCode, 503);
    assert.equal(r.headers['retry-after'], '5');
  });

  it('puts a job back when the agent hung up before it was handed over', async () => {
    const [id] = await queue('a1', ['c1']);
    const slow = new Client({ connectionString: TEST_DB });
    await slow.connect();
    try {
      await slow.query('BEGIN; LOCK TABLE checks IN ACCESS EXCLUSIVE MODE');
      const req = http.request(`${base}${NEXT}`, {
        method: 'POST',
        headers: { ...auth('a1'), 'content-type': 'application/json' },
      });
      req.on('error', () => undefined);
      req.end(JSON.stringify({ wait: 5, ...room(5, 1, 1) }));
      await new Promise((r) => setTimeout(r, 300)); // it is being looked for
      req.destroy();
      await new Promise((r) => setTimeout(r, 100));
      await slow.query('COMMIT');
    } finally {
      await slow.end();
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await status(id), 'pending');
    const { rows } = await q('SELECT leased_at, lease_expires FROM jobs WHERE id = $1', [id]);
    assert.deepEqual(rows[0], { leased_at: null, lease_expires: null });
    assert.deepEqual(slugs(await ask('a1')), ['c1'], 'for the next time it asks');
  });

  it('hands out again what an agent says it never got, and nothing that it holds', async () => {
    const [c1, c2, c3] = await queue('a1', ['c1', 'c2', 'c3']);
    const [shop] = await queue('a1', ['shop']);
    const [mine] = await queue('a1', ['c9'], true);
    await queue('a2', ['c1']);
    assert.equal((await ask('a2')).length, 1);
    assert.equal((await ask('a1', room(2, 1, 1))).length, 4);
    // the answer to its next question was cut off; it asks again, with one check running
    const again = await ask('a1', { ...room(9, 0, 2), lost: ['check', 'manual'], held: [c1] });
    assert.deepEqual(
      again.map((j) => j.job_id),
      [mine, c2, c3],
    );
    assert.equal(await status(shop), 'leased', 'browser tests are asked for on their own');
    assert.deepEqual(
      (await ask('a1', { ...room(0, 1), lost: ['browser'] })).map((j) => j.job_id),
      [shop],
    );
    assert.equal(await waiting('a2'), 0, 'another agent keeps what it has');
  });

  it('leaves a job alone that has been handed out again since', async () => {
    const [id] = await queue('a1', ['c1']);
    await ask('a1');
    const { rows } = await q('SELECT leased_at::text AS at FROM jobs WHERE id = $1', [id]);
    assert.equal(
      (await ask('a1', { ...room(5), lost: ['check'] })).length,
      1,
      'lost, and handed out again',
    );
    await q(Q.give_back, [[id], agents.a1, rows[0].at]);
    assert.equal(
      await status(id),
      'leased',
      'the first request noticing late that nobody reads its answer',
    );
    const now = (await q('SELECT leased_at::text AS at FROM jobs WHERE id = $1', [id])).rows[0].at;
    await q(Q.give_back, [[id], agents.a1, now]);
    assert.equal(await status(id), 'pending');
  });

  describe('with an older question of the agent still waiting', () => {
    const lines: Listener[] = [];
    const servers: FastifyInstance[] = [];
    const urls: string[] = [];
    before(async () => {
      for (let i = 0; i < 2; i++) {
        const line = new Listener(TEST_DB);
        const app = buildApp({ db: ctx.db, cfg: ctx.cfg, dns: fakeDns, wake: new JobWake(line) });
        await up(line);
        await app.listen({ port: 0, host: '127.0.0.1' });
        lines.push(line);
        servers.push(app);
        urls.push(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`);
      }
    });
    after(async () => {
      for (const line of lines) line.stop();
      for (const app of servers) await app.close();
    });
    /** A question that waits for up to ten seconds, and how long it took to be answered. */
    const waitingAt = (server: number, agent = 'a1', lost?: string[]) => {
      const t = Date.now();
      return fetch(`${urls[server]}${NEXT}`, {
        method: 'POST',
        headers: { ...auth(agent), 'content-type': 'application/json' },
        body: JSON.stringify({ wait: 10, ...room(5, 0, 2), lost }),
      }).then(async (r) => ({ status: r.status, ms: Date.now() - t, body: await r.text() }));
    };

    for (const [where, server] of [
      ['the same server', 0],
      ['another server', 1],
    ] as const)
      it(`drops it, on ${where}, so that it does not take the next job`, async () => {
        const old = waitingAt(server);
        await new Promise((r) => setTimeout(r, 300));
        const other = waitingAt(server, 'a2');
        await new Promise((r) => setTimeout(r, 300));
        const anew = waitingAt(0, 'a1', ['check', 'manual']);
        const o = await old;
        assert.equal(o.status, 204);
        assert.ok(o.ms < 5000, `answered after ${o.ms} ms`);
        const [id] = await queue('a1', ['c1']);
        const a = await anew;
        assert.deepEqual([a.status, JSON.parse(a.body).jobs[0].job_id], [200, id]);
        await queue('a2', ['c2']);
        assert.equal((await other).status, 200, 'another agent’s question went on waiting');
      });
  });

  it('gives a stopping agent’s run to another one, when any at the location may do it', async () => {
    await addAgent('s1', org, 'lab');
    await addAgent('s2', org, 'lab');
    await addChecks(['anyone'], org);
    await q(
      `INSERT INTO check_sites (check_id, site, every_agent) SELECT id, 'lab', false FROM checks WHERE slug = 'anyone'`,
    );
    await q(`UPDATE checks SET enabled = true, all_agents = false WHERE slug = 'anyone'`);
    await scheduleTick(ctx.db);
    const holder = async () =>
      (
        await q(
          `SELECT j.id, a.name FROM jobs j JOIN agents a ON a.id = j.agent_id WHERE a.site = 'lab' AND j.status IN ('pending', 'leased')`,
        )
      ).rows[0];
    const first = await holder();
    assert.deepEqual(slugs(await ask(first.name)), ['anyone']);
    const release = async (agent: string, id: number) =>
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/v1/agent/jobs/${id}/release`,
          headers: auth(agent),
        })
      ).json().released;
    assert.equal(await release(first.name === 's1' ? 's2' : 's1', first.id), false);
    assert.equal(await release(first.name, first.id), true);
    assert.equal(await status(first.id), 'expired');
    await scheduleTick(ctx.db);
    const next = await holder();
    assert.notEqual(next.name, first.name, 'the other agent runs it at once');
    await q(`DELETE FROM checks WHERE slug = 'anyone'`);
  });

  it('frees the jobs that nobody will answer, and no others', async () => {
    await addAgent('gone', org, 'attic');
    await addChecks(['either'], org);
    await q(
      `INSERT INTO check_sites (check_id, site, every_agent) SELECT id, 'attic', false FROM checks WHERE slug = 'either'`,
    );
    /** Moves the times of a job, in minutes from now. */
    const waitingSince = (id: number, m: number) =>
      q(
        'UPDATE jobs SET scheduled_for = now() + make_interval(secs => $2::float * 60) WHERE id = $1',
        [id, m],
      );
    const runningSince = (id: number, m: number, until: number) =>
      q(
        `UPDATE jobs SET status = 'leased', leased_at = now() + make_interval(secs => $2::float * 60), lease_expires = now() + make_interval(secs => $3::float * 60)
          WHERE id = $1`,
        [id, m, until],
      );
    // these checks run every minute
    const waits = await queue('a1', ['c1', 'c2']);
    await waitingSince(waits[0], -2);
    await waitingSince(waits[1], -3.1);
    const runs = await queue('a2', ['c1', 'c2', 'c3']);
    await runningSince(runs[0], -2, 0.5);
    await runningSince(runs[1], -2, -0.1);
    await runningSince(runs[2], -2, -0.1);
    const theirs = await queue('gone', ['c1', 'c2', 'c3', 'either']);
    await runningSince(theirs[0], -1, 5);
    await runningSince(theirs[1], -1.6, 5);
    await waitingSince(theirs[2], -1.2);
    await waitingSince(theirs[3], -1.2);
    await q(`UPDATE agents SET last_seen = now() - interval '2 minutes' WHERE name = 'gone'`);
    // the result of one of them is being stored at this very moment
    const storing = new Client({ connectionString: TEST_DB });
    await storing.connect();
    try {
      await storing.query('BEGIN');
      await storing.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [runs[2]]);
      await expireTick(ctx.db);
      await storing.query('COMMIT');
    } finally {
      await storing.end();
    }
    const jobs: [string, number, string][] = [
      ['has waited for two intervals', waits[0], 'pending'],
      ['has waited for more than three', waits[1], 'expired'],
      ['is within its time', runs[0], 'leased'],
      ['has run out of time', runs[1], 'expired'],
      ['has run out of time, with its result just coming in', runs[2], 'leased'],
      ['an agent took a minute before it went quiet', theirs[0], 'leased'],
      ['it took a while before that', theirs[1], 'expired'],
      ['waits for it to come back', theirs[2], 'pending'],
      ['waits for it while another agent could do it', theirs[3], 'expired'],
    ];
    for (const [what, id, is] of jobs) assert.equal(await status(id), is, `a job that ${what}`);
  });

  it('takes a late result for a job that was over before jobs had a team', async () => {
    const [id] = await queue('a1', ['c1']);
    await q(`UPDATE jobs SET status = 'expired', org_id = NULL, lane = NULL WHERE id = $1`, [id]);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: auth('a1'),
      payload: {
        job_id: id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 12,
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(await status(id), 'done');
  });

  describe('a person who wants to record', () => {
    const wants = async (agent: string) =>
      (
        await q(
          `INSERT INTO record_sessions (org_id, agent_id, created_by, start_url) VALUES ($1, $2, 'me', 'https://shop.example.com') RETURNING id`,
          [org, agents[agent]],
        )
      ).rows[0].id as string;
    beforeEach(() => q('DELETE FROM record_sessions'));

    it('is answered with whatever else there is, or alone when the agent takes one thing at a time', async () => {
      const id = await wants('a1');
      await queue('a1', ['c1']);
      const r = (await put('a1')).json();
      assert.deepEqual([r.record.id, slugs(r.jobs)], [id, ['c1']]);
      assert.equal(r.record.url, 'https://shop.example.com');
      assert.equal((await put('a1')).statusCode, 204, 'once');
      const again = await wants('a1');
      await queue('a1', ['c2']);
      const old = (await older('a1')).json();
      assert.deepEqual([old.record.id, Object.keys(old)], [again, ['record']]);
      assert.equal(await waiting('a1'), 1);
    });

    it('waits again when the answer did not reach the agent, until its browser has shown something', async () => {
      const id = await wants('a1');
      const other = await wants('a2');
      const lost = (held: string[]) =>
        put('a1', { ...room(5), lost: ['check', 'manual'], recordings: held });
      assert.equal((await put('a1')).json().record.id, id);
      assert.equal((await put('a2')).json().record.id, other);
      assert.equal((await lost([id])).statusCode, 204, 'the agent has it');
      assert.equal((await lost([])).json().record.id, id, 'it never arrived');
      await q('UPDATE record_sessions SET frame_seq = 1');
      assert.equal((await lost([])).statusCode, 204, 'its browser is open');
    });

    it('waits on when the jobs that go with it could not be read', async () => {
      const id = await wants('a1');
      await queue('a1', ['c1']);
      const r = await failing(() => put('a1'));
      assert.equal(r.statusCode, 500);
      assert.equal((await put('a1')).json().record.id, id);
    });
  });
});
