import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { derivePages, stepsOf, type TxRequest } from '../src/txview';
import { assertHas } from './dom';

const req = (o: number, t: number, y: string, u = 'https://shop.example.com/'): TxRequest => ({
  m: 'GET',
  u,
  s: 200,
  b: 100,
  t,
  o,
  ph: [0, 0, 0, t, 0],
  d: 'shop.example.com',
  p: null,
  y,
  st: null,
});

describe('transaction view data', () => {
  it('lays steps end to end when a run has no exact spans, marks the step that broke, and carries the usual time', () => {
    const base = new Map([['Search', 300]]);
    const exact = stepsOf(
      [
        { step: 'Open', startMs: 10, ms: 400 },
        { step: 'Search', startMs: 600, ms: 900 },
      ],
      [],
      true,
      base,
    );
    assert.deepEqual(
      exact.map((s) => [s.step, s.start, s.ms, s.base, s.fail]),
      [
        ['Open', 10, 400, null, false],
        ['Search', 600, 900, 300, true],
      ],
    );
    const fallback = stepsOf(
      undefined,
      [
        { step: 'Open', ms: 400 },
        { step: 'Search', ms: 900 },
        { step: 'TOTAL', ms: 1300 },
      ],
      false,
      base,
    );
    assert.deepEqual(
      fallback.map((s) => [s.step, s.start, s.ms]),
      [
        ['Open', 0, 400],
        ['Search', 400, 900],
      ],
    );
    assert.deepEqual(
      stepsOf([{ step: 5, startMs: 'x' }], [], false, base),
      [],
      'nonsense spans are ignored',
    );
  });

  it('turns each document request into a page that lasts until the next one', () => {
    const pages = derivePages(
      [
        req(0, 100, 'document', 'https://shop.example.com/'),
        req(20, 50, 'script'),
        req(1000, 300, 'document', 'https://shop.example.com/search?q=1'),
        req(1100, 90, 'image'),
      ],
      1400,
    );
    assert.deepEqual(
      pages.map((p) => [p.label, p.start, p.end]),
      [
        ['shop.example.com', 0, 1000],
        ['shop.example.com/search', 1000, 1400],
      ],
    );
    assert.deepEqual(derivePages([req(0, 10, 'image')], 100), []);
  });
});

describe('the run-view endpoint', () => {
  let ctx: TestCtx;
  let org: string;
  let checkId: string;
  let agent: string;
  let n = 100;
  const uids: string[] = [];
  const run = async (
    minsAgo: number,
    status: string,
    steps: Array<[string, number]>,
    spans?: object[],
  ) => {
    const uid = `job-${n++}`;
    uids.push(uid);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms, extra, error) VALUES ($1,$1,now() - make_interval(mins => $2),$3,$4,$5,'local','hq','c',$6,2000,$7,$8)`,
      [
        uid,
        minsAgo,
        checkId,
        org,
        agent,
        status,
        JSON.stringify({
          data: spans ? { step_spans: spans } : {},
          network: {
            failed: [{ url: 'https://shop.example.com/x.png', failure: 'net::ERR_FAILED' }],
          },
          console: { errors: ['boom'] },
        }),
        status === 'failed' ? 'expected the cart' : null,
      ],
    );
    for (const [s, ms] of steps)
      await ctx.db.query(
        `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,$2,$3, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [uid, s, ms],
      );
    return uid;
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'x.spec.ts',
    });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    for (let i = 0; i < 6; i++)
      await run(600 - i * 10, 'passed', [
        ['Open', 400],
        ['Search', 300],
      ]); // the usual: 400 and 300
    await run(
      10,
      'passed',
      [
        ['Open', 900],
        ['Search', 310],
      ],
      [
        { step: 'Open', startMs: 5, ms: 900 },
        { step: 'Search', startMs: 920, ms: 310 },
      ],
    );
    await run(
      5,
      'failed',
      [
        ['Open', 410],
        ['Search', 1500],
      ],
      [
        { step: 'Open', startMs: 3, ms: 410 },
        { step: 'Search', startMs: 430, ms: 1500 },
      ],
    );
    const slow = uids[6];
    for (const [i, r] of (
      [
        [0, 'https://shop.example.com/', 'document', 200, 120],
        [130, 'https://cdn.example.com/app.js', 'script', 200, 80],
        [950, 'https://shop.example.com/search', 'document', 200, 300],
        [1000, 'https://shop.example.com/x.png', 'image', 404, 60],
      ] as const
    ).entries()) {
      await ctx.db.query(
        `INSERT INTO run_requests (run_uid, seq, step, url, domain, method, status, resource_type, start_ms, wait_ms, receive_ms, total_ms, bytes, org_id, ts) VALUES ($1,$2,$3,$4,$5,'GET',$6,$7,$8,$9,10,$10,500, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [
          slow,
          i,
          i < 2 ? 'Open' : 'Search',
          r[1],
          new URL(r[1]).hostname,
          r[3],
          r[2],
          r[0],
          r[4] - 10,
          r[4],
        ],
      );
    }
    await ctx.db.query(
      `INSERT INTO page_perf (run_uid, page, ttfb_ms, load_ms, org_id, ts) VALUES ($1, 'home', 90, 800, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
      [slow],
    );
    const dir = path.join(ctx.cfg.artifactDir, slow, 'test-results', 'x');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['film-0000900-0.jpg', 'film-0001250-1.jpg', '99-failure.png'])
      fs.writeFileSync(path.join(dir, f), 'x');
  });
  after(async () => {
    await ctx.close();
  });
  const view = async (q: string) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/run-view?${q}`,
        headers: ADMIN,
      })
    ).json();

  it('returns a run laid out for the timeline: steps against their usual time, pages, requests, pictures, errors', async () => {
    const d = await view(`uid=${uids[6]}`);
    assert.equal(d.run.uid, uids[6]);
    assert.equal(d.run.status, 'passed');
    assert.deepEqual(
      d.steps.map(
        (s: { step: string; start: number; ms: number; base: number | null; fail: boolean }) => [
          s.step,
          s.start,
          s.ms,
          s.base,
          s.fail,
        ],
      ),
      [
        ['Open', 5, 900, 400, false],
        ['Search', 920, 310, 300, false],
      ],
    );
    assert.equal(d.requests.length, 4);
    assert.equal(d.requests[3].s, 404);
    assert.equal(d.requests[1].st, 'Open');
    assert.equal(d.total, 4);
    assert.deepEqual(
      d.pages.map((p: { label: string }) => p.label),
      ['shop.example.com', 'shop.example.com/search'],
    );
    assert.deepEqual(
      d.frames.map((f: { at: number }) => f.at),
      [900, 1250],
    );
    assert.match(d.frames[0].url, new RegExp(`/artifacts/${uids[6]}/.*film-0000900-0\\.jpg`));
    assert.equal(d.shots.length, 1);
    assert.match(d.shots[0], /99-failure\.png$/);
    assert.ok(d.span >= 1250, 'the timeline reaches the last picture');
    assert.equal(d.perf[0].page, 'home');
    assert.equal(d.errors.network[0].what, 'net::ERR_FAILED');
    assert.deepEqual(d.errors.console, ['boom']);
  });

  it('marks the step a failed run broke on, and walks between runs of one agent', async () => {
    const f = await view(`uid=${uids[7]}`);
    assert.deepEqual(
      f.steps.map((s: { fail: boolean }) => s.fail),
      [false, true],
    );
    assert.equal(f.latest, true);
    assert.equal(f.next, null);
    assert.equal(f.prev, uids[6]);
    const p = await view(`uid=${uids[6]}`);
    assert.equal(p.next, uids[7]);
    assert.equal(p.latest, false);
    assert.equal((await view('latest=1&agent=local')).run.uid, uids[7]);
    assert.equal(
      (await view(`near=${Date.now() - 10 * 60_000}&agent=local`)).run.uid,
      uids[6],
      'the run closest to a moment',
    );
  });

  it("refuses another team's or an unknown check, and answers an unknown run with nothing", async () => {
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/checks/00000000-0000-0000-0000-000000000000/run-view?latest=1',
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
    assert.equal((await view('uid=job-99999')).run, null);
    assert.equal(
      (await view("uid=job-1'; DROP TABLE runs;--")).run?.uid ?? 'none',
      uids[7],
      'a malformed uid is ignored and the latest run comes back',
    );
  });

  it('the check page puts the transaction view and the metric choices on the Transaction tab', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assertHas(page, '.txview[data-chart="txchart"]');
    assertHas(page, '[id="txmetric"]');
    assertHas(page, '[value="step:Open"]');
    assertHas(page, '#transaction');
    assert.match(page, /txview\.js/);
  });
});
