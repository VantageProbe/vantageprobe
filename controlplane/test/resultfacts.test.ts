import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  AGENT_AUTH,
  addCheckVia,
  enc,
  form,
  leaseUntil,
  makeApp,
  type TestCtx,
} from './helpers';
import type { Db } from '../src/db';
import { scrubValues } from '../src/secrets';
import { getRepo, orgTestsDir } from '../src/testrepo';
import { resolveJobs, setVariable, TeamValues } from '../src/variables';

/** What a result is read with is what its run had: the settings the job was handed out with, and every secret it was given. */
describe('reading a result with what its run was given', () => {
  let ctx: TestCtx;
  let org = '';
  const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows;
  const send = (url: string, fields: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...ADMIN, ...form },
      payload: enc(fields),
    });
  const secret = async (name: string, value: string) =>
    assert.equal((await send('/settings/secrets', { name, value })).statusCode, 302);
  const lease = async (slug: string) => {
    const cache: { job_id: number; check: { slug: string; type?: string } }[] = [];
    const i = await leaseUntil(ctx, cache, slug);
    assert.ok(i >= 0, `a job for ${slug}`);
    return cache[i] as (typeof cache)[number] & {
      check: { config: Record<string, unknown>; env?: Record<string, string> };
    };
  };
  const post = async (job_id: number, o: Record<string, unknown>) => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id,
        status: 'failed',
        started_at: new Date().toISOString(),
        duration_ms: 5,
        ...o,
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    return (await q('SELECT * FROM runs WHERE job_id = $1', [job_id]))[0];
  };
  before(async () => {
    ctx = await makeApp();
    org = (await q(`SELECT id FROM orgs WHERE slug = 'main'`))[0].id;
    await q('UPDATE agents SET browser = true');
  });
  after(async () => {
    await ctx.close();
  });

  it('hides a secret wherever it was named: the check, a variable, a team default, a saved proxy, the browser test', async () => {
    const values: Record<string, string> = {
      IN_CHECK: 'value-of-the-check',
      IN_VARIABLE: 'value-of-a-variable',
      IN_DEFAULTS: 'value-of-a-default',
      IN_PROXY: 'value-of-the-proxy',
      IN_TEST: 'value-of-the-test',
      ELSEWHERE: 'value-of-no-concern',
    };
    for (const [n, v] of Object.entries(values)) await secret(n, v);
    await setVariable(ctx.db, org, 'login', null, '{{secret.IN_VARIABLE}}', 't');
    await q(
      `INSERT INTO browser_defaults (org_id, settings, updated_by) VALUES ($1, $2, 't')
       ON CONFLICT (org_id) DO UPDATE SET settings = EXCLUDED.settings`,
      [org, JSON.stringify({ pw_headers: 'x-key: {{secret.IN_DEFAULTS}}' })],
    );
    await q(
      `INSERT INTO proxy_profiles (org_id, name, url, updated_by) VALUES ($1, 'office', 'http://me:{{secret.IN_PROXY}}@proxy.test:3128', 't')`,
      [org],
    );
    const repo = await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'));
    await repo.write('shop.steps.json', '[{"action":"fill","value":"{{secret.IN_TEST}}"}]');
    await repo.write('shop.spec.ts', '// generated');
    await repo.deploy('Add shop', 'admin', '');
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      type: 'browser',
      cfg_spec: 'shop.spec.ts',
    });
    await q(`UPDATE checks SET config = config || $1 WHERE slug = 'shop'`, [
      JSON.stringify({
        proxy: '@office',
        grep: '{{var.login}} {{secret.IN_CHECK}}',
      }),
    ]);
    const job = await lease('shop');
    const given = JSON.stringify(job);
    for (const [n, v] of Object.entries(values))
      assert.equal(given.includes(v), n !== 'ELSEWHERE', `${n} was given to the run`);
    const said = Object.values(values).join(' | ');
    const run = await post(job.job_id, {
      error: said,
      data: { note: said },
      requests: [{ url: `https://x.test/?a=${values.IN_PROXY}` }],
    });
    assert.equal(run.error, '*** | *** | *** | *** | *** | value-of-no-concern');
    assert.equal(run.extra.data.note, run.error);
    const [req] = await q('SELECT url FROM run_requests WHERE run_uid = $1', [run.uid]);
    assert.equal(req.url, 'https://x.test/?a=***');
  });

  it('knows a site as its own when the address comes from a variable', async () => {
    await setVariable(ctx.db, org, 'site', null, 'https://www.shop.test', 't');
    await addCheckVia(ctx, { name: 'Var', slug: 'var', target: '{{var.site}}/cart' });
    const job = await lease('var');
    const run = await post(job.job_id, {
      requests: [{ url: 'https://static.shop.test/a.js' }, { url: 'https://other.test/b.js' }],
    });
    const rows = await q('SELECT provider FROM run_requests WHERE run_uid = $1 ORDER BY seq', [
      run.uid,
    ]);
    assert.deepEqual(
      rows.map((r) => r.provider),
      ['Origin', 'Other third party'],
    );
    assert.equal(run.target, '{{var.site}}/cart', 'the run keeps what the check says');
  });

  it('judges a run by the check as it was when the run began, and records that version', async () => {
    await secret('OLD_KEY', 'old-key-value-1');
    await addCheckVia(ctx, {
      name: 'Path',
      slug: 'path',
      type: 'traceroute',
      target: 'a.test',
      cfg_fail_hops_over: '9',
    });
    const [c] = await q(`SELECT id, config FROM checks WHERE slug = 'path'`);
    const versions = async () =>
      (await q('SELECT version FROM check_versions WHERE check_id = $1 ORDER BY 1', [c.id])).map(
        (v) => v.version as number,
      );
    assert.deepEqual(await versions(), [1]);
    const hops = [
      { hop: 1, ip: '203.0.113.1', loss_pct: 0, avg_ms: 1 },
      { hop: 2, ip: '203.0.113.2', loss_pct: 0, avg_ms: 2 },
    ];
    const edit = async (over: string) =>
      assert.equal(
        (
          await send(`/checks/${c.id}`, {
            name: 'Path',
            type: 'traceroute',
            target: 'a.test',
            interval_seconds: '30',
            timeout_seconds: '60',
            enabled: 'on',
            all_agents: 'on',
            cfg_fail_hops_over: over,
          })
        ).statusCode,
        302,
      );
    // two hops are fine for the version the job is handed out with, and too many for the one saved while it runs
    const job = await lease('path');
    await edit('1');
    assert.deepEqual(await versions(), [1, 2]);
    const before = await post(job.job_id, { status: 'passed', data: { hops } });
    assert.deepEqual([before.status, before.check_version], ['passed', 1]);
    const next = await lease('path');
    const after = await post(next.job_id, { status: 'passed', data: { hops } });
    assert.deepEqual([after.status, after.check_version], ['failed', 2]);
    assert.match(after.error, /2 hops, more than the 1 allowed/);
  });

  it('reads the variables and secrets of a team once, however many checks need them', async () => {
    let asked: string[] = [];
    const db = new Proxy(ctx.db, {
      get: (t, k) =>
        k === 'query'
          ? (sql: string, p?: unknown[]) => {
              asked.push(sql);
              return t.query(sql, p);
            }
          : Reflect.get(t, k),
    }) as Db;
    const team = new TeamValues(db, ctx.cfg, org);
    const checks = Array.from({ length: 20 }, (_, i) => ({
      type: 'http',
      target: `{{var.site}}/${i}`,
      config: {
        headers: { a: '{{secret.IN_CHECK}}', b: '{{secret.IN_VARIABLE}}' },
        proxy: '@office',
      },
    }));
    const jobs = await resolveJobs(team, checks);
    assert.equal(jobs[19].target, 'https://www.shop.test/19');
    assert.deepEqual((jobs[19].config as { headers: unknown }).headers, {
      a: 'value-of-the-check',
      b: 'value-of-a-variable',
    });
    const once = asked.length;
    asked = [];
    await resolveJobs(new TeamValues(db, ctx.cfg, org), checks.slice(0, 1));
    assert.equal(once, asked.length, 'twenty checks cost what one costs');
  });

  it('takes a secret made of digits out of texts, and leaves a number that contains it a number', () => {
    const out = scrubValues(
      {
        duration_ms: 1234567,
        error: 'code 123456 refused',
        data: { '123456': [123456, 'x123456'] },
      },
      ['123456'],
    );
    assert.deepEqual(out, {
      duration_ms: 1234567,
      error: 'code *** refused',
      data: { '***': [123456, 'x***'] },
    });
  });

  it('still hides a secret that was taken out of the check while the run was going', async () => {
    const make = {
      type: 'http',
      interval_seconds: '30',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
    };
    await addCheckVia(ctx, {
      ...make,
      name: 'Keyed',
      slug: 'keyed',
      target: 'https://x.test/{{secret.OLD_KEY}}',
    });
    const [c] = await q(`SELECT id FROM checks WHERE slug = 'keyed'`);
    const job = await lease('keyed');
    assert.match(JSON.stringify(job), /old-key-value-1/);
    const r = await send(`/checks/${c.id}`, { ...make, name: 'Keyed', target: 'https://x.test/' });
    assert.equal(r.statusCode, 302);
    const run = await post(job.job_id, { error: 'no answer from https://x.test/old-key-value-1' });
    assert.equal(run.error, 'no answer from https://x.test/***');
  });
});
