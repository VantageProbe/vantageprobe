import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { asSystem } from '../src/db';
import { catalogue, parseQuery, QueryError, runQuery, toCsv } from '../src/explore';
import { rollupTick } from '../src/storage';
import { fitQuery } from '../src/explorepage';

describe('explore: one query engine for the page, the API and the boards', () => {
  let ctx: TestCtx;
  let org: string;
  let mine: Record<string, string>, theirs: Record<string, string>;
  const DAYS = 4;
  const q = (o: Record<string, unknown>) => asSystem(() => runQuery(ctx.db, org, parseQuery(o)));
  const exact = async (sql: string, args: unknown[] = []) =>
    (await asSystem(() => ctx.db.query(sql, [org, ...args]))).rows[0];

  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Web', slug: 'web', tags: 'prod, shop', group_name: 'store' });
    await addCheckVia(ctx, { name: 'Api', slug: 'api' });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    const ids = Object.fromEntries(
      (await ctx.db.query(`SELECT slug, id FROM checks WHERE org_id = $1`, [org])).rows.map((r) => [
        r.slug,
        r.id,
      ]),
    );
    // two agents: the test agent (no site) and one in Paris
    const local = (
      await ctx.db.query(`SELECT id FROM agents WHERE org_id = $1 AND NOT system LIMIT 1`, [org])
    ).rows[0].id;
    const paris = (
      await ctx.db.query(
        `INSERT INTO agents (name, token_hash, org_id, site, provider, region) VALUES ('paris-1', $2, $1, 'Paris', 'aws', 'eu-west-3') RETURNING id`,
        [org, sha256('syn_paris')],
      )
    ).rows[0].id;
    // a run every half hour per check and agent for DAYS days: web 100..190 ms, api 1000 ms and one failure a day
    const rows: unknown[][] = [];
    for (let i = 0; i < DAYS * 48; i++)
      for (const [agent, site] of [
        [local, 'l'],
        [paris, 'p'],
      ]) {
        rows.push([
          `w-${site}-${i}`,
          i * 30 + 1,
          ids.web,
          'web',
          agent,
          'passed',
          100 + (i % 10) * 10,
        ]);
        rows.push([
          `a-${site}-${i}`,
          i * 30 + 1,
          ids.api,
          'api',
          agent,
          i % 48 === 7 ? 'failed' : 'passed',
          1000,
        ]);
      }
    for (const r of rows)
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, agent_uuid, status, duration_ms)
         VALUES ($1, $1, now() - make_interval(mins => $2), $3, $8, $4, 'x', $5, $6, $7)`,
        [...r, org],
      );
    // a manual run is left out of everything
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, agent_uuid, status, duration_ms, manual)
       VALUES ('manual-1', 'manual-1', now() - interval '3 minutes', $1, $2, 'web', 'x', $3, 'passed', 99999, true)`,
      [ids.web, org, local],
    );
    await rollupTick(ctx.db);
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/orgs',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Other' }),
    });
    const tok = async (slug: string, t: string) => {
      await ctx.db.query(
        `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = $1), $2, $3, 'viewer', 't')`,
        [slug, `t-${slug}`, sha256(t)],
      );
      return { authorization: `Bearer ${t}` };
    };
    mine = await tok('main', 'cs_explore_main');
    theirs = await tok('other', 'cs_explore_other');
  });
  after(async () => {
    await ctx.close();
  });

  it('answers from raw runs over a short range: averages per check, worst first, manual runs left out', async () => {
    const r = await q({ measure: 'duration', stat: 'avg', by: 'check', range: '24h' });
    assert.equal(r.mode, 'raw');
    assert.deepEqual(
      r.groups.map((g) => g.key),
      ['api', 'web'],
      'slowest first',
    );
    const e = await exact(
      `SELECT avg(duration_ms)::float8 AS v, count(*)::int AS n FROM runs WHERE org_id = $1 AND test_id = 'web' AND status = 'passed' AND NOT COALESCE(manual, false) AND ts >= now() - interval '24 hours'`,
    );
    const web = r.groups.find((g) => g.key === 'web')!;
    assert.equal(web.n, e.n);
    assert.ok(Math.abs(web.value! - e.v) < 1e-6);
    assert.equal(web.label, 'Web', 'a check is keyed by slug and named by name');
    assert.equal(r.series.length, 2);
    assert.ok(r.series[0].points.length > 10, 'a line over time');
    assert.ok(
      r.groups.every((g) => g.value! < 5000),
      'the 99,999 ms manual run is not counted',
    );
  });

  it('answers a long range from hourly rollups plus the raw runs after them, matching the raw numbers', async () => {
    const r = await q({ measure: 'runs', range: '7d' });
    assert.equal(r.mode, 'rollup');
    const all = await exact(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'passed')::int AS p FROM runs WHERE org_id = $1 AND NOT COALESCE(manual, false)`,
    );
    assert.equal(
      r.total.value,
      all.n,
      'every run counted once: rolled-up hours and the hour still going',
    );
    const av = await q({ measure: 'availability', range: '7d' });
    assert.ok(Math.abs(av.total.value! - (100 * all.p) / all.n) < 1e-9);
    const fails = await q({ measure: 'failures', by: 'check', range: '7d' });
    assert.equal(fails.groups[0].key, 'api');
    assert.equal(fails.groups[0].value, all.n - all.p);
    // percentiles from merged sketches: within the sketch's 2% of the exact value
    const p95 = await q({ measure: 'duration', stat: 'p95', by: 'check', range: '7d' });
    const web = p95.groups.find((g) => g.key === 'web')!;
    const e = await exact(
      `SELECT percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS v FROM runs WHERE org_id = $1 AND test_id = 'web' AND status = 'passed' AND NOT COALESCE(manual, false)`,
    );
    assert.ok(Math.abs(web.value! - Number(e.v)) / Number(e.v) < 0.021, `${web.value} vs ${e.v}`);
  });

  it('filters and splits by tag without counting a run twice, and a split key can be used as a filter', async () => {
    const byTag = await q({ measure: 'runs', by: 'tag', range: '24h' });
    const keys = byTag.groups.map((g) => g.key).sort();
    assert.deepEqual(keys, ['(no tag)', 'prod', 'shop']);
    const runs = await q({ measure: 'runs', range: '24h' });
    assert.equal(
      byTag.total.value,
      runs.total.value,
      'the whole counts each run once, though web is in two tags',
    );
    const prod = await q({ measure: 'runs', by: 'check', range: '24h', tag: 'prod' });
    assert.deepEqual(
      prod.groups.map((g) => g.key),
      ['web'],
    );
    const untagged = await q({ measure: 'runs', by: 'check', range: '24h', tag: '(no tag)' });
    assert.deepEqual(
      untagged.groups.map((g) => g.key),
      ['api'],
    );
    const sites = await q({ measure: 'runs', by: 'site', range: '7d' });
    assert.deepEqual(sites.groups.map((g) => g.key).sort(), ['Paris', 'hq']);
    for (const s of ['Paris', 'hq']) {
      const one = await q({ measure: 'runs', by: 'agent', range: '7d', site: s });
      assert.equal(
        one.total.value,
        sites.groups.find((g) => g.key === s)!.value,
        `drilling into ${s}`,
      );
    }
    const both = await q({ measure: 'runs', range: '24h', check: 'web,api' });
    assert.equal(both.total.value, runs.total.value, 'comma-separated values are either');
    const grp = await q({ measure: 'runs', range: '24h', group: 'store', by: 'check' });
    assert.deepEqual(
      grp.groups.map((g) => g.key),
      ['web'],
    );
  });

  it('says plainly what is wrong with a query', () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ measure: 'nope' }, /unknown measure "nope"/],
      [{ measure: 'duration', by: 'colour' }, /can be split by check, agent/],
      [{ measure: 'runs', stat: 'p95' }, /can be summed up by sum/],
      [{ measure: 'duration', from: '2026-01-02', to: '2026-01-01' }, /from before to/],
      [{ measure: 'duration', from: '2020-01-01', to: '2026-01-01' }, /at most 400 days/],
    ];
    for (const [query, msg] of bad)
      assert.throws(
        () => parseQuery(query),
        (e: Error) => e instanceof QueryError && msg.test(e.message),
      );
    // people limited to some groups of checks get only the checks' numbers
    assert.equal(fitQuery({ measure: 'rum:lcp', by: 'page' }, true).measure, 'duration');
    assert.equal(fitQuery({ measure: 'rum:lcp', by: 'page' }, false).by, 'page');
    assert.equal(fitQuery({ measure: 'duration', by: 'page', stat: 'sum' }, false).by, 'none');
    const cat = catalogue();
    assert.deepEqual(
      cat.map((s) => s.source),
      ['runs', 'rum', 'devices', 'apps'],
    );
    assert.ok(cat[0].measures.some((m) => m.id === 'phase:wait'));
  });

  it('writes CSV: a row per group and time, then the whole range per group', async () => {
    const r = await q({ measure: 'duration', stat: 'avg', by: 'check', range: '6h' });
    const lines = toCsv(r).trim().split('\n');
    assert.equal(lines[0], 'time,check,label,duration_avg,n');
    assert.ok(lines.some((l) => /^\d{4}-\d\d-\d\dT.*,web,Web,\d/.test(l)));
    assert.ok(lines.some((l) => /^,api,Api,1000,\d+$/.test(l)));
  });

  it('serves the API, for this team only', async () => {
    const get = (url: string, h: Record<string, string>) =>
      ctx.app.inject({ method: 'GET', url: `/api/v1/org${url}`, headers: h });
    const ok = await get('/query?measure=failures&by=check&range=24h', mine);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().groups[0].key, 'api');
    const bad = await get('/query?measure=nope', mine);
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /unknown measure/);
    const other = await get('/query?measure=runs&by=check&range=7d', theirs);
    assert.equal(other.statusCode, 200);
    assert.equal(other.json().total.n, 0, 'another team sees none of our runs');
    assert.deepEqual(other.json().groups, []);
    const csv = await get('/query?measure=runs&by=check&range=24h&format=csv', mine);
    assert.match(String(csv.headers['content-type']), /text\/csv/);
    assert.match(csv.body, /^time,check,label,runs_sum,n\n/);
    const m = await get('/measures', mine);
    assert.equal(m.json().sources[0].source, 'runs');
  });

  it('shows the Explore page: pickers, the number, the chart, the table with drill-down links', async () => {
    const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
    const p = await get('/explore?measure=duration&stat=avg&by=site&range=7d');
    assert.equal(p.statusCode, 200);
    assert.match(p.body, /<h1>Explore<\/h1>/);
    assert.match(p.body, /<option value="duration" selected>Run time<\/option>/);
    assert.match(p.body, /class="ichart"/);
    assert.match(
      p.body,
      /href="\/explore\?[^"]*site=Paris[^"]*by=agent|href="\/explore\?[^"]*by=agent[^"]*site=Paris/,
    );
    assert.match(p.body, /from hourly summaries/);
    assert.match(
      p.body,
      /GET \/api\/v1\/org\/query\?measure=duration&amp;stat=avg&amp;by=site&amp;range=7d/,
    );
    assert.match(
      p.body,
      /href="\/explore"[^>]*aria-current|aria-current="page"[^>]*href="\/explore"|href="\/explore"/,
    );
    // a split or statistic that does not fit the measure is dropped, not an error
    const fit = await get('/explore?measure=rum:lcp&by=check&stat=sum');
    assert.equal(fit.statusCode, 200);
    assert.match(fit.body, /<option value="p75" selected>/);
    assert.match(fit.body, /No visits in this range/);
    const check = await get('/explore?measure=runs&by=check&range=24h');
    assert.match(check.body, /href="\/checks\/web">Open check/);
    const csv = await get('/explore.csv?measure=runs&by=check&range=24h');
    assert.equal(csv.statusCode, 200);
    assert.match(String(csv.headers['content-disposition']), /vantageprobe-runs\.csv/);
  });

  it('says when a period is longer than a source is kept', async () => {
    const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
    const long = (await get('/explore?measure=rum:lcp&range=90d')).body;
    assert.match(
      long,
      /Real users are kept 14 days on this server, so this shows at most the last 14\./,
    );
    assert.match(long, /RUM_RETENTION_DAYS/);
    assert.doesNotMatch((await get('/explore?measure=rum:lcp&range=7d')).body, /are kept 14 days/);
    assert.doesNotMatch(
      (await get('/explore?measure=duration&range=90d')).body,
      /are kept/,
      'runs live on in the rollups',
    );
  });
});
