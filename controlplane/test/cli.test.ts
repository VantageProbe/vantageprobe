import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_AUTH, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';

const CLI = path.resolve(__dirname, '../../../cli/vantageprobe.mjs');

describe('vantageprobe CLI', () => {
  let ctx: TestCtx;
  let url: string;
  let dir: string;
  let file: string;
  const cli = (args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const p = spawn('node', [CLI, ...args], {
        env: { ...process.env, VANTAGEPROBE_URL: url, VANTAGEPROBE_TOKEN: 'cs_cli' },
        cwd: dir,
      });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code: code ?? -1, out }));
    });
  const write = (doc: unknown) => fs.writeFileSync(file, JSON.stringify(doc));
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'cli', $1, 'admin', 'test')`,
      [sha256('cs_cli')],
    );
    url = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
    file = path.join(dir, 'vantageprobe.json');
  });
  after(async () => {
    await ctx.close();
  });

  it('plans and applies environments, variables and checks, then reports no drift', async () => {
    write({
      environments: ['staging'],
      variables: { baseUrl: { default: 'https://prod.test', staging: 'https://stg.test' } },
      checks: [
        {
          name: 'Home',
          slug: 'home',
          type: 'http',
          target: '{{var.baseUrl}}/',
          interval_seconds: 60,
          tags: ['Prod'],
          config: { assertions: ['status = 200', 'time < 800'] },
        },
        {
          name: 'Stg',
          slug: 'stg',
          type: 'http',
          target: '{{var.baseUrl}}/',
          interval_seconds: 120,
          environment: 'staging',
        },
      ],
    });
    const plan = await cli(['diff', '--exit-code']);
    assert.equal(plan.code, 1);
    assert.match(plan.out, /\+ environment staging/);
    assert.match(plan.out, /\+ check home/);
    assert.match(plan.out, /\+ variable baseUrl \[staging\]/);
    const ap = await cli(['apply']);
    assert.equal(ap.code, 0, ap.out);
    assert.match(ap.out, /Applied 5 changes/);
    const row = (
      await ctx.db.query(
        `SELECT tags, environment_id, config FROM checks WHERE slug IN ('home','stg') ORDER BY slug`,
      )
    ).rows;
    assert.deepEqual(row[0].tags, ['prod']);
    assert.ok(row[1].environment_id);
    assert.equal(row[0].config.assertions.length, 2);
    const again = await cli(['diff', '--exit-code']);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /No changes/);
  });

  it('detects changes and updates only what the file manages', async () => {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    d.checks[0].interval_seconds = 30;
    d.checks[0].config.assertions = ['status = 200'];
    write(d);
    const plan = await cli(['diff', '--exit-code']);
    assert.equal(plan.code, 1);
    assert.match(plan.out, /~ check home {2}\(.*interval_seconds.*config.*\)/);
    assert.equal((await cli(['apply'])).code, 0);
    assert.equal(
      (await ctx.db.query(`SELECT interval_seconds FROM checks WHERE slug = 'home'`)).rows[0]
        .interval_seconds,
      30,
    );
    assert.equal((await cli(['diff', '--exit-code'])).code, 0);
  });

  it('exports what is there, and the export applies cleanly', async () => {
    const out = path.join(dir, 'export.json');
    assert.equal((await cli(['export', '-f', out])).code, 0);
    const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(doc.checks.map((c: any) => c.slug).sort(), ['home', 'stg']);
    assert.equal(doc.variables.baseUrl.staging, 'https://stg.test');
    assert.deepEqual(doc.environments, ['staging']);
    assert.equal(
      (await cli(['diff', '-f', out, '--exit-code'])).code,
      0,
      'export then diff is empty',
    );
  });

  it('prune removes what the file lacks; without it nothing is deleted', async () => {
    write({
      environments: ['staging'],
      variables: { baseUrl: { default: 'https://prod.test', staging: 'https://stg.test' } },
      checks: [
        {
          name: 'Stg',
          slug: 'stg',
          type: 'http',
          target: '{{var.baseUrl}}/',
          interval_seconds: 120,
          environment: 'staging',
        },
      ],
    });
    assert.equal(
      (await cli(['diff', '--exit-code'])).code,
      0,
      'a missing check is not drift without --prune',
    );
    const p = await cli(['diff', '--prune']);
    assert.match(p.out, /- check home/);
    assert.equal((await cli(['apply', '--prune'])).code, 0);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM checks WHERE slug = 'home'`)).rows[0].n,
      0,
    );
  });

  it('reports bad input and a bad token clearly', async () => {
    fs.writeFileSync(file, '{ nope');
    assert.match((await cli(['diff'])).out, /cannot read/);
    write({ checks: [] });
    const p = spawn('node', [CLI, 'diff'], {
      env: { ...process.env, VANTAGEPROBE_URL: url, VANTAGEPROBE_TOKEN: 'wrong' },
      cwd: dir,
    });
    let o = '';
    p.stderr.on('data', (d) => (o += d));
    const code: number = await new Promise((r) => p.on('close', r));
    assert.equal(code, 2);
    assert.match(o, /401|Unauthorized|token/i);
  });

  it('run: triggers checks, waits for agents to report and fails the build when one failed', async () => {
    await ctx.db.query(`UPDATE checks SET enabled = true WHERE slug = 'stg'`);
    for (const status of ['passed', 'failed']) {
      await ctx.db.query(`UPDATE jobs SET status = 'done'`);
      const done = cli(['run', 'stg', '--timeout', '30']);
      const end = Date.now() + 20_000;
      let answered = false;
      while (Date.now() < end && !answered) {
        const r = await ctx.app.inject({
          method: 'GET',
          url: '/api/v1/agent/jobs/next?wait=0',
          headers: AGENT_AUTH,
        });
        if (r.statusCode === 200) {
          await ctx.app.inject({
            method: 'POST',
            url: '/api/v1/agent/results',
            headers: AGENT_AUTH,
            payload: {
              job_id: r.json().job_id,
              status,
              error: status === 'failed' ? 'boom' : undefined,
              started_at: new Date().toISOString(),
              duration_ms: 50,
            },
          });
          answered = true;
        } else await new Promise((r2) => setTimeout(r2, 300));
      }
      const res = await done;
      assert.equal(res.code, status === 'passed' ? 0 : 1, res.out);
      assert.match(
        res.out,
        status === 'passed' ? /✓ stg: 1\/1 agents passed/ : /✗ stg: 0\/1 agents passed .*boom/,
      );
    }
  });

  it('gate: records a change, waits for its release gate and exits by the verdict', async () => {
    // No runs around an old change: too few to judge, exit 3.
    const at = new Date(Date.now() - 40 * 60000).toISOString();
    const quiet = await cli([
      'change',
      '--title',
      'quiet deploy',
      '--check',
      'stg',
      '--at',
      at,
      '--gate',
    ]);
    assert.equal(quiet.code, 3, quiet.out);
    assert.match(
      quiet.out,
      /Recorded change [0-9a-f-]{36}\.\n\? quiet deploy: No check this change affects ran around it/,
    );
    assert.match(quiet.out, new RegExp(`${url}/changes/[0-9a-f-]{36}`));
    // A fresh change stays pending; the timeout ends the wait with exit 3.
    const fresh = await cli([
      'change',
      '--title',
      'fresh deploy',
      '--check',
      'stg',
      '--gate',
      '--timeout',
      '1',
      '--every',
      '1',
    ]);
    assert.equal(fresh.code, 3, fresh.out);
    assert.match(fresh.out, /… Watching: no regression so far/);
    assert.match(fresh.out, /still watching when the timeout ran out/);
    // Runs that got much slower after the change: exit 1 and name the check.
    const c = (await ctx.db.query(`SELECT id, org_id FROM checks WHERE slug = 'stg'`)).rows[0];
    const agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    for (let i = 0; i < 10; i++)
      for (const [mins, ms] of [
        [95 - i * 5, 200 + i],
        [38 - i * 2.5, 900 + i],
      ])
        await ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms) VALUES ($1,$1, now() - $2::float8 * interval '1 minute', $3,$4,$5,'local','hq','stg','passed',$6)`,
          [`cli-gate-${i}-${mins}`, mins, c.id, c.org_id, agent, ms],
        );
    const id = (await ctx.db.query(`SELECT id FROM change_events WHERE title = 'quiet deploy'`))
      .rows[0].id;
    const bad = await cli(['gate', id, '--min-runs', '5']);
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /✗ quiet deploy: 1 check got worse after the change: Stg\./);
    assert.match(bad.out, /✗ stg: Slower: the median run took \d+% longer/);
    assert.equal((await cli(['gate'])).code, 2);
  });
});
