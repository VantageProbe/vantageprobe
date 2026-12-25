import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  ADMIN,
  AGENT_AUTH,
  addCheckVia,
  enc,
  form,
  makeApp,
  runCheck,
  type TestCtx,
} from './helpers';
import { sha256 } from '../src/auth';
import { OtlpExporter } from '../src/otlp';
import { scheduleTick } from '../src/scheduler';

// An agent reports a run the moment it is over. Its network path takes longer to trace, and is added to the run when it is there.
const hop = (n: number, ip: string, o: Record<string, unknown> = {}) => ({
  hop: n,
  ip,
  loss_pct: 0,
  sent: 10,
  last_ms: n + 0.4,
  avg_ms: n + 0.5,
  best_ms: n,
  worst_ms: n + 1,
  stdev_ms: 0.25,
  ...o,
});
const PATH = {
  path_target: 'example.com',
  path_measured_at: '2026-12-01T10:00:00Z',
  path_jitter_ms: 0.5,
  hops: [
    hop(1, '10.0.0.1'),
    hop(2, '198.51.100.7', { loss_pct: 40, alts: [{ ip: '198.51.100.8', avg_ms: 3 }] }),
    hop(3, '203.0.113.9', { loss_pct: 30 }),
  ],
};
const PROXY = {
  used: true,
  address: 'proxy.test:3128',
  sent: 10,
  received: 9,
  loss_pct: 10,
  min_ms: 1,
  avg_ms: 2,
  max_ms: 3,
  jitter_ms: 0.5,
};

type Answer = { job_id: unknown; status: string; error?: string };

describe('what an agent adds to a run it has reported', () => {
  let ctx: TestCtx;
  const exported: any[] = [];
  let exporter: OtlpExporter;
  const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows;
  const post = async (results: unknown[], headers = AGENT_AUTH) => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results/batch',
      headers,
      payload: { results },
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().results as Answer[];
  };
  const idOf = (uid: string) => Number(uid.slice('job-'.length));
  /** Adds to runs, and says how each addition was answered. */
  const add = async (...items: [uid: string, adds: unknown][]) =>
    (await post(items.map(([uid, adds]) => ({ job_id: idOf(uid), adds })))).map((a) =>
      a.error ? `${a.status}: ${a.error}` : a.status,
    );
  /** A run whose path is still to come. */
  const pending = (slug: string, o: Record<string, unknown> = {}) =>
    runCheck(ctx, slug, { path_pending: true, ...o });
  const runOf = async (uid: string) => (await q('SELECT * FROM runs WHERE uid = $1', [uid]))[0];
  const hopsOf = (uid: string) =>
    q('SELECT hop, ip, loss_pct, alts, verdict FROM hops WHERE run_uid = $1 ORDER BY hop', [uid]);

  before(async () => {
    exporter = new OtlpExporter('http://collector.test:4318', {}, 'vp', (async (
      url: string,
      init: { body: string },
    ) => {
      exported.push({ kind: url.split('/').pop(), body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    }) as never);
    ctx = await makeApp({}, undefined, undefined, { otlp: exporter });
    for (const slug of ['whole', 'later', 'third', 'site'])
      await addCheckVia(ctx, { name: slug, slug });
    await addCheckVia(ctx, { name: 'Ping', slug: 'ping', type: 'ping', target: 'example.com' });
    await addCheckVia(ctx, {
      name: 'Trace',
      slug: 'trace',
      type: 'traceroute',
      target: 'example.com',
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('is stored exactly like what comes with the result', async () => {
    const outcome = {
      status: 'failed',
      error: 'connection refused',
      steps: { dns: 3 },
      data: { bytes: 5 },
    };
    const whole = await runCheck(ctx, 'whole', {
      ...outcome,
      data: { ...outcome.data, ...PATH, proxy: PROXY },
    });
    const later = await pending('later', outcome);

    const before = await runOf(later);
    assert.equal(before.path_pending, true);
    assert.deepEqual(
      [before.status, before.error, before.dest_loss_pct, before.path_sig, before.problem_hop],
      ['failed', 'connection refused', null, null, null],
      'the outcome is there, and nothing is made up about the path',
    );
    assert.deepEqual(await hopsOf(later), []);

    assert.deepEqual(await add([later, { ...PATH, proxy: PROXY }]), ['ok']);
    /** Everything that is stored for a run, but for what is about it alone. */
    const stored = async (uid: string) =>
      JSON.parse(
        JSON.stringify({
          run: await runOf(uid),
          latest: (await q('SELECT * FROM run_latest WHERE uid = $1', [uid]))[0],
          hops: await q('SELECT * FROM hops WHERE run_uid = $1 ORDER BY hop', [uid]),
        }),
        (k, v) =>
          [
            'uid',
            'run_id',
            'run_uid',
            'job_id',
            'check_id',
            'ts',
            'test_id',
            'test_name',
            'queued_ms',
            'clock',
          ].includes(k)
            ? undefined
            : v,
      );
    const [a, b] = [await stored(whole), await stored(later)];
    assert.equal(a.hops.length, 3);
    assert.deepEqual([a.run.dest_loss_pct, a.run.problem_hop], [30, 2]);
    assert.equal(a.run.extra.data.hop_count, 3);
    assert.equal(a.run.extra.data.hops, undefined, 'the hops have a table of their own');
    assert.deepEqual(b, a);
  });

  it('counts once: what is sent again, or comes when nothing is missing, changes nothing', async () => {
    const uid = await pending('later');
    assert.deepEqual(await add([uid, PATH]), ['ok']);
    const [run, hops] = [await runOf(uid), await hopsOf(uid)];
    const other = { path_target: 'elsewhere', hops: [hop(1, '10.9.9.9')], proxy: PROXY };
    assert.deepEqual(await add([uid, PATH], [uid, other]), ['ok', 'ok']);
    assert.deepEqual([await runOf(uid), await hopsOf(uid)], [run, hops]);

    const whole = await runCheck(ctx, 'whole', { data: { bytes: 1 } });
    const was = await runOf(whole);
    assert.deepEqual(await add([whole, PATH]), ['ok']);
    assert.deepEqual([await runOf(whole), await hopsOf(whole)], [was, []]);
  });

  it('cannot change what the run found', async () => {
    const uid = await pending('later', { data: { bytes: 7, response: { status: 200 } } });
    const was = await runOf(uid);
    assert.deepEqual(
      await add([
        uid,
        {
          ...PATH,
          bytes: 1,
          response: { status: 500 },
          status: 'failed',
          error: 'no',
          mtu: { pmtu: 9 },
          dest_loss_pct: 99,
        },
      ]),
      ['ok'],
    );
    const is = await runOf(uid);
    assert.deepEqual(
      [is.status, is.error, is.duration_ms, is.ts, is.dest_loss_pct],
      [was.status, was.error, was.duration_ms, was.ts, 30],
    );
    const { bytes, response, mtu, status, dest_loss_pct } = is.extra.data;
    assert.deepEqual(
      [bytes, response, mtu, status, dest_loss_pct],
      [7, { status: 200 }, undefined, undefined, undefined],
    );
  });

  it('may be the numbers of the proxy alone, when the path came with the result', async () => {
    const uid = await pending('later', {
      data: { ...PATH, proxy: { used: true, address: 'proxy.test:3128' } },
    });
    const hops = await hopsOf(uid);
    assert.equal(hops.length, 3);
    assert.deepEqual(await add([uid, { proxy: PROXY }]), ['ok']);
    const run = await runOf(uid);
    assert.equal(run.path_pending, null);
    assert.deepEqual(run.extra.data.proxy, PROXY);
    assert.deepEqual([run.dest_loss_pct, run.extra.data.hop_count], [30, 3]);
    assert.deepEqual(await hopsOf(uid), hops);
  });

  it('may be no more than why there is no path', async () => {
    const uid = await pending('later');
    assert.deepEqual(await add([uid, { path_note: 'the name does not resolve' }]), ['ok']);
    const run = await runOf(uid);
    assert.deepEqual(
      [run.path_pending, run.extra.data.path_note, run.dest_loss_pct],
      [null, 'the name does not resolve', null],
    );
  });

  it('leaves a ping the loss it measured itself', async () => {
    const uid = await pending('ping', { data: { dest_loss_pct: 12, jitter_ms: 4 } });
    assert.equal((await runOf(uid)).dest_loss_pct, 12);
    assert.deepEqual(await add([uid, PATH]), ['ok']);
    const run = await runOf(uid);
    assert.equal(run.dest_loss_pct, 12);
    assert.equal((await hopsOf(uid)).length, 3);
  });

  it('is nothing a traceroute has: its path is the result', async () => {
    const uid = await pending('trace', { data: PATH });
    assert.equal((await runOf(uid)).path_pending, null);
  });

  it('comes with the whole result when the agent had no answer to the first', async () => {
    const uid = await pending('later', { data: { bytes: 3 } });
    const again = (o: object) => ({
      job_id: idOf(uid),
      status: 'passed',
      started_at: new Date().toISOString(),
      duration_ms: 200,
      ...o,
    });
    assert.deepEqual(
      (await post([again({ path_pending: true, data: { bytes: 3 } })])).map((a) => a.status),
      ['ok'],
    );
    assert.equal((await runOf(uid)).path_pending, true, 'it is still to come');
    assert.deepEqual(
      (await post([again({ data: { bytes: 3, ...PATH } })])).map((a) => a.status),
      ['ok'],
    );
    assert.equal((await runOf(uid)).path_pending, null);
    assert.equal((await hopsOf(uid)).length, 3);
    // and one that brings none ends the wait: the agent has nothing more to say
    const none = await pending('later');
    const single = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: { ...again({}), job_id: idOf(none) },
    });
    assert.equal(single.statusCode, 200);
    assert.equal((await runOf(none)).path_pending, null);
  });

  it('is answered on its own, between results and other additions', async () => {
    const runs = [await pending('later'), await pending('whole')];
    // a job that is out, and one of another agent
    await q(
      `INSERT INTO agents (name, site, token_hash, org_id) SELECT 'second', 'x', $1, id FROM orgs WHERE slug = 'main'`,
      [sha256('syn_second')],
    );
    await q(`UPDATE pair_last SET next_due = now()`);
    await scheduleTick(ctx.db);
    const lease = async (headers: Record<string, string>) =>
      (await ctx.app.inject({ url: '/api/v1/agent/jobs/next?wait=0', headers })).json().job_id;
    const second = { authorization: 'Bearer syn_second' };
    const [open, theirs] = [await lease(AGENT_AUTH), await lease(second)];
    const result = {
      job_id: open,
      status: 'passed',
      started_at: new Date().toISOString(),
      duration_ms: 1,
    };
    const answers = await post([
      { job_id: idOf(runs[0]), adds: PATH },
      { job_id: theirs, adds: PATH },
      { job_id: 999_999, adds: PATH },
      { job_id: idOf(runs[0]), adds: 'x' },
      { job_id: idOf(runs[0]), adds: [PATH] },
      { job_id: 'x', adds: PATH },
      { job_id: idOf(runs[1]), adds: { hops: 'none', proxy: 5, path_target: null } },
    ]);
    assert.deepEqual(
      answers.map((a) => a.error ?? a.status),
      [
        'ok',
        'unknown job',
        'unknown job',
        'adds must be an object',
        'adds must be an object',
        'job_id required',
        'ok',
      ],
    );
    assert.ok(answers.every((a) => a.status === (a.error ? 'invalid' : 'ok')));
    assert.equal((await hopsOf(runs[0])).length, 3);

    assert.match((await add([`job-${open}`, PATH]))[0], /^invalid: its run was not reported$/);
    // in one request with the result it adds to, it is looked at after that, whatever their order
    assert.deepEqual(
      (
        await post([
          { job_id: open, adds: PATH },
          { ...result, path_pending: true },
        ])
      ).map((a) => a.status),
      ['ok', 'ok'],
    );
    const run = await runOf(`job-${open}`);
    assert.deepEqual([run.path_pending, (await hopsOf(run.uid)).length], [null, 3]);
    await q(`UPDATE jobs SET status = 'expired' WHERE id = $1`, [theirs]);
    assert.deepEqual(
      (await post([{ job_id: theirs, adds: PATH }], second)).map((a) => a.error),
      ['its run was not reported'],
    );
    await q(`DELETE FROM agents WHERE name = 'second'`);
  });

  it('cannot come from another team', async () => {
    const uid = await pending('later');
    await q(
      `WITH o AS (INSERT INTO orgs (slug, name) VALUES ('other', 'Other') RETURNING id)
       INSERT INTO agents (name, site, token_hash, org_id) SELECT 'theirs', 'x', $1, id FROM o`,
      [sha256('syn_theirs')],
    );
    const [answer] = await post([{ job_id: idOf(uid), adds: PATH }], {
      authorization: 'Bearer syn_theirs',
    });
    assert.deepEqual([answer.status, answer.error], ['invalid', 'unknown job']);
    assert.equal((await runOf(uid)).path_pending, true);
  });

  it('is stored without the values of secrets', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'PROXY_PASSWORD', value: 'hunter2-value' }),
    });
    assert.equal(r.statusCode, 302, r.body);
    await addCheckVia(ctx, {
      name: 'Secret',
      slug: 'secret',
      target: 'https://example.com/?key={{secret.PROXY_PASSWORD}}',
    });
    const uid = await pending('secret');
    assert.deepEqual(
      await add([
        uid,
        {
          ...PATH,
          path_note: 'no way to user:hunter2-value@proxy',
          proxy: { note: 'hunter2-value' },
        },
      ]),
      ['ok'],
    );
    const { data } = (await runOf(uid)).extra;
    assert.equal(data.path_note, 'no way to user:***@proxy');
    assert.ok(!JSON.stringify(data).includes('hunter2'));
  });

  it('is exported once more as the numbers of the network, at the time of the run', async () => {
    await exporter.flush();
    exported.length = 0;
    const at = new Date(Date.now() - 60_000).toISOString();
    const uid = await pending('site', { started_at: at, duration_ms: 420 });
    await exporter.flush();
    assert.deepEqual(exported.map((e) => e.kind).sort(), ['metrics', 'traces']);
    const points = (e: any): Record<string, any[]> =>
      Object.fromEntries(
        e.body.resourceMetrics[0].scopeMetrics[0].metrics.map((m: any) => [
          m.name.replace('vantageprobe.check.', ''),
          (m.gauge ?? m.histogram).dataPoints,
        ]),
      );
    const run = points(exported.find((e) => e.kind === 'metrics'));
    assert.deepEqual(Object.keys(run).sort(), ['duration', 'run.duration', 'success']);

    exported.length = 0;
    assert.deepEqual(await add([uid, { ...PATH, proxy: PROXY }]), ['ok']);
    assert.deepEqual(await add([uid, PATH]), ['ok']); // a repeat is not exported again
    await exporter.flush();
    assert.deepEqual(
      exported.map((e) => e.kind),
      ['metrics'],
      'the run has its span already',
    );
    const path = points(exported[0]);
    assert.deepEqual(
      Object.fromEntries(Object.entries(path).map(([k, v]) => [k, v.map((p) => p.asDouble)])),
      {
        'network.loss': [30],
        'network.jitter': [0.5],
        'network.hops': [3],
        'proxy.loss': [10],
        'proxy.latency': [2],
        'proxy.jitter': [0.5],
      },
      'and a run is not counted twice',
    );
    assert.equal(path['network.loss'][0].timeUnixNano, run.duration[0].timeUnixNano);
    assert.deepEqual(path['network.loss'][0].attributes, run.success[0].attributes);
  });

  describe('when the database has trouble', () => {
    const error = console.error;
    before(() => {
      console.error = () => {};
    });
    afterEach(async () => {
      await q('DROP TRIGGER IF EXISTS refuse ON hops');
    });
    after(() => {
      console.error = error;
    });
    /** Makes writing the hop with this address fail with this code. */
    const refuse = async (code: string, ip: string) => {
      await q(
        `CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ip = '${ip}' THEN RAISE EXCEPTION 'refused by the test' USING ERRCODE = '${code}'; END IF; RETURN NEW; END $$`,
      );
      await q(`CREATE TRIGGER refuse BEFORE INSERT ON hops FOR EACH ROW EXECUTE FUNCTION refuse()`);
    };
    const bad = { hops: [hop(1, '192.0.2.66')] };

    it('refuses only the addition that cannot be stored', async () => {
      const uids = [await pending('whole'), await pending('later'), await pending('third')];
      await refuse('22000', '192.0.2.66');
      const answers = await add([uids[0], PATH], [uids[1], bad], [uids[2], PATH]);
      assert.deepEqual(answers, [
        'ok',
        'invalid: the network path could not be stored: refused by the test',
        'ok',
      ]);
      assert.deepEqual(
        await Promise.all(uids.map(async (u) => (await hopsOf(u)).length)),
        [3, 0, 3],
      );
    });

    it('asks for all of them again when the trouble is the database itself', async () => {
      const uids = [await pending('whole'), await pending('later')];
      await refuse('53100', '192.0.2.66');
      const items: [string, unknown][] = [
        [uids[0], PATH],
        [uids[1], bad],
      ];
      assert.deepEqual(
        (await add(...items)).map((a) => a.split(':')[0]),
        ['retry', 'retry'],
      );
      assert.equal((await runOf(uids[0])).path_pending, true, 'nothing is half stored');
      await q('DROP TRIGGER refuse ON hops');
      assert.deepEqual(await add(...items), ['ok', 'ok']);
    });
  });

  it('costs no more statements for many runs than for one', async () => {
    const slugs = ['whole', 'later', 'third', 'site'];
    const count = async (n: number) => {
      const uids: string[] = [];
      for (const s of slugs.slice(0, n)) uids.push(await pending(s));
      let statements = 0;
      const original = pg.Client.prototype.query;
      pg.Client.prototype.query = function (this: unknown, ...a: unknown[]) {
        const text = String(
          typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string } | undefined)?.text,
        );
        if (/UPDATE runs|INTO hops|FROM jobs|changes_notify/.test(text)) statements++;
        return (original as (...x: unknown[]) => unknown).apply(this, a);
      } as typeof original;
      try {
        const answers = await add(...uids.map((u): [string, unknown] => [u, PATH]));
        assert.ok(answers.every((a) => a === 'ok'));
      } finally {
        pg.Client.prototype.query = original;
      }
      return statements;
    };
    assert.equal(await count(1), 4); // the jobs, the runs, the hops, and word to the open pages
    assert.equal(await count(4), 4);
  });
});
