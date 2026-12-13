import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { fisherGreater, holm, lnGamma, mannWhitney, releaseGate } from '../src/releasegate';

const close = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} ≉ ${b}`);

describe('release gate: statistics, against reference values (scipy.stats)', () => {
  it('lnGamma', () => {
    close(lnGamma(5), Math.log(24), 1e-12);
    close(lnGamma(0.5), Math.log(Math.sqrt(Math.PI)), 1e-12);
    close(lnGamma(101), 363.73937555556347, 1e-9);
  });
  it("Fisher's exact test, one-sided", () => {
    // fisher_exact([[5,5],[0,10]], alternative='greater')
    close(fisherGreater(0, 10, 5, 10), 0.016253869969040248, 1e-12);
    close(fisherGreater(0, 8, 4, 7), 0.025641025641025644, 1e-12);
    assert.equal(fisherGreater(3, 10, 0, 10), 1);
  });
  it('Mann–Whitney U, asymptotic with continuity and ties', () => {
    // mannwhitneyu(after, before, alternative='greater', method='asymptotic')
    close(mannWhitney([1, 2, 3], [4, 5, 6]), 0.04042779918502612, 1e-6);
    close(
      mannWhitney(
        [1, 1.02, 0.98, 1.0, 1.01, 0.99, 1.0, 1.03],
        [1.1, 1.3, 1.2, 1.25, 1.4, 1.3, 1.2],
      ),
      0.0006878678923405625,
      1e-6,
    );
    close(mannWhitney([4, 5, 6], [1, 2, 3], true), 0.04042779918502612, 1e-6);
    assert.equal(mannWhitney([5, 5, 5], [5, 5, 5]), 1, 'all tied: nothing to see');
  });
  it('Holm', () => {
    assert.deepEqual(
      holm([0.01, 0.04, 0.03]).map((p) => +p.toFixed(6)),
      [0.03, 0.06, 0.06],
    );
    assert.deepEqual(holm([0.5, 0.9]), [1, 1]);
  });
});

describe('release gate: runs around a change', () => {
  let ctx: TestCtx;
  let org: string;
  let agent: string;
  const ids: Record<string, string> = {};
  let n = 1;
  const api = { authorization: 'Bearer cs_gate' };
  const run = (slug: string, minsAgo: number, status: string, ms: number, agentName = 'local') =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms) VALUES ($1,$1, now() - $2::float8 * interval '1 minute', $3,$4,$5,$6,'hq',$7,$8,$9)`,
      [`g-${n++}`, minsAgo, ids[slug], org, agent, agentName, slug, status, ms],
    );
  const change = async (title: string, minsAgo: number, scope: Record<string, string>) =>
    (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/org/changes',
        headers: api,
        payload: { title, ts: new Date(Date.now() - minsAgo * 60000).toISOString(), ...scope },
      })
    ).json().id as string;
  const gate = async (id: string, q = '') => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/org/changes/${id}/gate${q}`,
      headers: api,
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };

  before(async () => {
    ctx = await makeApp();
    for (const s of ['slower', 'steady', 'flaky', 'sparse', 'newagent'])
      await addCheckVia(ctx, {
        name: s[0].toUpperCase() + s.slice(1),
        slug: s,
        target: `https://${s}.example.com`,
        tags: 'web',
      });
    for (const r of (await ctx.db.query('SELECT id, slug FROM checks')).rows) ids[r.slug] = r.id;
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'gate', $2, 'admin', 'test')`,
      [org, sha256('cs_gate')],
    );
    // A change 40 minutes ago. Before it (100..41 min ago) every check is healthy at about 200 ms.
    const jitter = (i: number) => 190 + ((i * 7) % 21);
    for (const s of ['slower', 'steady', 'flaky', 'newagent'])
      for (let i = 0; i < 12; i++) await run(s, 99 - i * 4.5, 'passed', jitter(i));
    for (let i = 0; i < 2; i++) await run('sparse', 90 - i * 10, 'passed', 200);
    // After it (39..12 min ago): slower takes three times as long, flaky fails most runs, steady is as before.
    for (let i = 0; i < 10; i++) {
      const at = 39 - i * 3;
      await run('slower', at, 'passed', 3 * jitter(i + 3));
      await run('steady', at, 'passed', jitter(i + 5));
      await run('flaky', at, i < 8 ? 'failed' : 'passed', jitter(i));
      // newagent: the usual agent is fine; a new, slow agent that only appears after the change is not the change.
      await run('newagent', at, 'passed', jitter(i + 1));
      await run('newagent', at, 'passed', 5000, 'brand-new');
    }
    await run('sparse', 30, 'passed', 200);
  });
  after(async () => {
    await ctx.close();
  });

  it('fails when checks got worse, names them and says why, and ignores agents new after the change', async () => {
    const g = await gate(await change('deploy web v2', 40, { tag: 'web' }));
    assert.equal(g.status, 'fail');
    assert.equal(g.window.complete, true);
    const by = Object.fromEntries(g.checks.map((c: any) => [c.slug, c]));
    assert.equal(by.slower.verdict, 'regressed');
    assert.match(by.slower.reasons.join(' '), /Slower: the median run took \d+% longer/);
    assert.ok(by.slower.timeRatio > 2.5 && by.slower.timeP < 0.05);
    assert.equal(by.flaky.verdict, 'regressed');
    assert.match(
      by.flaky.reasons.join(' '),
      /More runs failed: 0 of 12 before \(0%\), 8 of 10 after \(80%\)/,
    );
    assert.equal(by.steady.verdict, 'unchanged');
    assert.equal(by.newagent.verdict, 'unchanged');
    assert.equal(by.newagent.agents, 1);
    assert.equal(by.newagent.after.runs, 10);
    assert.equal(by.sparse.verdict, 'too_few_runs');
    assert.match(by.sparse.reasons[0], /2 runs before and 1 after/);
    assert.equal(g.checks[0].verdict, 'regressed', 'worst first');
    assert.match(g.summary, /2 checks got worse after the change: Flaky, Slower/);
  });

  it('passes when the checks it touches are as before', async () => {
    const g = await gate(await change('steady config', 40, { check: 'steady' }));
    assert.equal(g.status, 'pass');
    assert.equal(g.checks.length, 1);
    assert.match(g.summary, /No check got worse: 1 compared/);
  });

  it('is inconclusive with too few runs, and the options are honoured', async () => {
    const id = await change('sparse deploy', 40, { check: 'sparse' });
    const g = await gate(id);
    assert.equal(g.status, 'inconclusive');
    assert.match(g.summary, /Too few runs/);
    // asking for fewer runs is bounded at 3, so 2 before is still too few
    assert.equal((await gate(id, '?min_runs=1')).window.options.minRuns, 3);
    const wide = await gate(
      await change('steady again', 40, { check: 'steady' }),
      '?before=30&after=20',
    );
    assert.equal(wide.window.options.beforeMin, 30);
    assert.equal(wide.window.options.afterMin, 20);
    assert.ok(wide.checks[0].before.runs < 12, 'a shorter window before sees fewer runs');
  });

  it('stays pending until the window after is complete, but fails early on a clear regression', async () => {
    const calm = await gate(await change('fresh', 10, { check: 'steady' }));
    assert.equal(calm.status, 'pending');
    assert.equal(calm.window.complete, false);
    assert.match(calm.summary, /It can pass in 20 min/);
    // The same story seen from 15 minutes after the 40-minute-old change: slower already got worse.
    const id = await change('early', 40, { check: 'slower' });
    const early = await releaseGate(ctx.db, org, id, {}, new Date(Date.now() - 15 * 60000));
    assert.equal(early?.status, 'fail');
    assert.equal(early?.window.complete, false);
  });

  it('is shown on the change page and the list, escapes text, and stays inside the team', async () => {
    const id = await change('<b>deploy</b> web', 40, { tag: 'web' });
    const page = await ctx.app.inject({ method: 'GET', url: `/changes/${id}`, headers: ADMIN });
    assert.equal(page.statusCode, 200);
    for (const re of [
      /Got worse/,
      /More runs failed/,
      /Fisher's exact test/,
      /vantageprobe gate /,
      /name="min_runs"/,
    ])
      assert.match(page.body, re);
    assert.ok(!page.body.includes('<b>deploy</b>'));
    const list = (await ctx.app.inject({ method: 'GET', url: '/changes', headers: ADMIN })).body;
    assert.match(list, new RegExp(`href="/changes/${id}"`));
    assert.match(list, /badge bad">Got worse/);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/changes/not-a-uuid', headers: ADMIN }))
        .statusCode,
      404,
    );
    await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('rival','Rival')`);
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug='rival'), 'r', $1, 'admin', 'test')`,
      [sha256('cs_rival')],
    );
    const other = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/org/changes/${id}/gate`,
      headers: { authorization: 'Bearer cs_rival' },
    });
    assert.equal(other.statusCode, 404);
  });
});
