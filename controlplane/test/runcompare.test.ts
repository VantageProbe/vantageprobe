import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { diffRuns } from '../src/runcompare';

const base = {
  status: 'passed',
  error: null,
  duration_ms: 300,
  agent_id: 'lon',
  check_version: 3,
  request_count: null,
  failed_requests: null,
  console_errors: null,
  page_errors: null,
  path_sig: null,
  dest_loss_pct: null,
  extra: null,
} as const;

describe('diffRuns', () => {
  it('marks the status, a slower step, a step not reached and an extra one', () => {
    const d = diffRuns(
      { ...base, status: 'failed', error: 'timed out waiting for the server', duration_ms: 5200 },
      base,
      [
        { step: 'dns', ms: 12 },
        { step: 'wait', ms: 5000 },
        { step: 'retry', ms: 40 },
      ],
      [
        { step: 'dns', ms: 10 },
        { step: 'wait', ms: 150 },
        { step: 'download', ms: 30 },
      ],
      [],
      [],
    );
    const res = d.facts.find((f) => f.label === 'Result');
    assert.ok(res?.changed);
    const by = Object.fromEntries(d.steps.map((s) => [s.step, s.kind]));
    assert.equal(by.dns, 'same', 'a 2 ms change is noise');
    assert.equal(by.wait, 'slower');
    assert.equal(by.download, 'missing');
    assert.equal(by.retry, 'new');
    assert.ok(d.summary.length > 0);
  });

  it('leaves out headers that change on every answer, keeps the ones that matter', () => {
    const mk = (h: Record<string, string>) => ({
      ...base,
      extra: { data: { response: { headers: h } } },
    });
    const d = diffRuns(
      mk({ date: 'Tue', 'x-request-id': 'a1', server: 'nginx/1.25', 'content-type': 'text/html' }),
      mk({ date: 'Mon', 'x-request-id': 'b2', server: 'nginx/1.24', 'content-type': 'text/html' }),
      [],
      [],
      [],
      [],
    );
    assert.deepEqual(
      d.headers.map((h) => h.name),
      ['server'],
    );
  });

  it('finds the first hop where the route differs', () => {
    const hop = (n: number, ip: string) => ({ hop: n, ip, rdns: null, loss_pct: 0 });
    const d = diffRuns(
      base,
      base,
      [],
      [],
      [hop(1, '10.0.0.1'), hop(2, '62.1.1.1'), hop(3, '93.0.0.9')],
      [hop(1, '10.0.0.1'), hop(2, '62.1.1.2'), hop(3, '93.0.0.9')],
    );
    assert.equal(d.path?.same, false);
    assert.equal(d.path?.firstDiff, 2);
  });

  it('makes nothing of a network path that only one of the two runs has', () => {
    const hop = (n: number, ip: string, loss = 0) => ({ hop: n, ip, rdns: null, loss_pct: loss });
    const path = [hop(1, '10.0.0.1'), hop(2, '93.0.0.9')];
    const known = (loss: number) => ({
      ...base,
      path_sig: 'abc',
      dest_loss_pct: loss,
      extra: {
        data: {
          widgets: 5,
          hop_count: 2,
          destination_reached: true,
          proxy: { used: true, address: 'px:3128', sent: 10, received: 10, loss_pct: 0 },
        },
      },
    });
    const without = {
      ...base,
      extra: { data: { widgets: 6, proxy: { used: true, address: 'px:3128' } } },
    };
    for (const [a, b, of] of [
      [without, known(0), [[], path]],
      [known(0), without, [path, []]],
      [without, known(40), [[], path]],
    ] as const) {
      const d = diffRuns(a, b, [], [], [...of[0]], [...of[1]]);
      assert.deepEqual(
        d.facts.filter((f) => f.changed),
        [],
      );
      assert.equal(d.path, null);
      assert.deepEqual(
        d.other.map((o) => o.key),
        ['widgets'],
        'what both of them say is compared',
      );
    }
    // a loss that is there is worth telling, also when the other run has no path
    const d = diffRuns(known(40), without, [], [], path, []);
    assert.deepEqual(
      d.facts.filter((f) => f.changed).map((f) => f.label),
      ['Loss at the destination (%)'],
    );
  });

  it('says nothing stands out for two runs that went the same way', () => {
    const d = diffRuns(base, base, [{ step: 'dns', ms: 10 }], [{ step: 'dns', ms: 11 }], [], []);
    assert.equal(d.facts.filter((f) => f.changed).length, 0);
    assert.equal(d.summary.length, 0);
  });
});

describe('compare page', () => {
  let ctx: TestCtx;
  let good: string;
  let older: string;
  let bad: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    older = await runCheck(ctx, 'shop', { steps: { dns: 10, wait: 140 } });
    good = await runCheck(ctx, 'shop', {
      steps: { dns: 10, wait: 150 },
      data: { status_code: 200, response: { headers: { server: 'nginx/1.24' } } },
    });
    bad = await runCheck(ctx, 'shop', {
      status: 'failed',
      error: 'HTTP 503 from the server',
      steps: { dns: 11, wait: 4200 },
      data: { status_code: 503, response: { headers: { server: 'nginx/1.25' } } },
    });
    // the runs land in the order they were made
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '30 minutes' WHERE uid = $1`, [
      older,
    ]);
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '20 minutes' WHERE uid = $1`, [good]);
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '10 minutes' WHERE uid = $1`, [bad]);
  });
  after(async () => {
    await ctx?.close();
  });

  it('sets a failed run against the last good run by default', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `/runs/${bad}/compare`, headers: ADMIN });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Last good run/);
    assert.match(r.body, new RegExp(`<option value="${good}" selected`));
    assert.match(r.body, /What changed/);
    assert.match(r.body, /503/);
    assert.match(r.body, /nginx\/1\.25/);
    assert.match(r.body, /class="cmp-step slower"/);
  });

  it('sets a run that passed against a typical run, and offers the other choices', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `/runs/${good}/compare`, headers: ADMIN });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /class="cmp-presets"/);
    assert.match(r.body, /class="chip on"[^>]*>A typical run on /);
    assert.match(r.body, new RegExp(`<option value="${older}" selected`));
    assert.match(r.body, /This run took/);
  });

  it('offers the same moment on another agent', async () => {
    const org = (await ctx.db.query('SELECT org_id FROM runs WHERE uid = $1', [older])).rows[0]
      .org_id;
    const tokyo = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('tokyo','tokyo','cmp-tokyo',$1) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    await ctx.db.query(`UPDATE runs SET agent_uuid = $1, agent_id = 'tokyo' WHERE uid = $2`, [
      tokyo,
      older,
    ]);
    try {
      const r = await ctx.app.inject({
        method: 'GET',
        url: `/runs/${good}/compare?vs=agent:tokyo`,
        headers: ADMIN,
      });
      assert.match(r.body, /class="chip on"[^>]*>Same time on tokyo/);
      assert.match(r.body, new RegExp(`<option value="${older}" selected`));
    } finally {
      const own = (
        await ctx.db.query('SELECT agent_uuid, agent_id FROM runs WHERE uid = $1', [good])
      ).rows[0];
      await ctx.db.query(`UPDATE runs SET agent_uuid = $1, agent_id = $2 WHERE uid = $3`, [
        own.agent_uuid,
        own.agent_id,
        older,
      ]);
    }
  });

  it('compares with the run picked', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/runs/${bad}/compare?with=${older}`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Compared with/);
    assert.match(r.body, new RegExp(`<option value="${older}" selected`));
  });

  it('falls back to the last good run when the pick is not a run of the check', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/runs/${bad}/compare?with=job-999999`,
      headers: ADMIN,
    });
    assert.match(r.body, new RegExp(`<option value="${good}" selected`));
  });

  it('says so when there is no good run to compare with', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/runs/${older}/compare`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /No good run to compare with/);
  });

  it('is not found for a run that is not there or of another team', async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/runs/job-424242/compare',
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 404);
    const other = await ctx.db.query<{ id: string }>(
      `INSERT INTO orgs (slug, name) VALUES ('other','Other') RETURNING id`,
    );
    await ctx.db.query(`UPDATE runs SET org_id = $1 WHERE uid = $2`, [other.rows[0].id, older]);
    const r2 = await ctx.app.inject({
      method: 'GET',
      url: `/runs/${older}/compare`,
      headers: ADMIN,
    });
    assert.equal(r2.statusCode, 404);
  });

  it('is linked from the check page and the run page', async () => {
    const id = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${id}?run=${bad}`,
      headers: ADMIN,
    });
    assert.match(r.body, new RegExp(`href="/runs/${bad}/compare"[^>]*>Compare with last good run`));
  });
});
