import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { ADMIN, enc, form, leaseUntil, makeApp, type TestCtx } from './helpers';
import { encodePng, type Raster } from '../src/png';
import { pendingTick } from '../src/pendingeval';
import { fakeDns } from './helpers';

const AGENT = { authorization: 'Bearer syn_testtoken_local' };
const solid = (w: number, h: number): Raster => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([250, 250, 250, 255], i * 4);
  return { width: w, height: h, data };
};
async function tarOf(files: Record<string, Buffer>): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-hold-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const chunks: Buffer[] = [];
  for await (const c of tar.c({ gzip: true, cwd: dir, portable: true }, [
    'test-results',
  ]) as unknown as AsyncIterable<Buffer>)
    chunks.push(c);
  fs.rmSync(dir, { recursive: true, force: true });
  return Buffer.concat(chunks);
}

// A passed result of a check that compares pictures is not final until its pictures arrive. Telling people "resolved" first and "failed"
// a moment later is the flap this holds back.
describe('alerts for a passed result that is still to be compared with its pictures', () => {
  let ctx: TestCtx;
  const sent: string[] = [];
  const pendingJobs: { job_id: number; check: { slug: string } }[] = [];
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  let checkId = '';
  let ruleId = '';
  before(async () => {
    ctx = await makeApp({}, (async (_u: string, init: { body: string }) => {
      sent.push(init.body);
      return { ok: true, status: 200 };
    }) as never);
    await q('UPDATE agents SET browser = true');
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Shop',
        slug: 'shop',
        interval_seconds: '60',
        timeout_seconds: '60',
        enabled: 'on',
        all_agents: 'on',
        type: 'browser',
        target: 'https://shop.example.com',
        cfg_spec: 'a.spec.ts',
        cfg_visual: 'on',
        cfg_visual_set: '1',
        cfg_visual_tolerance: '0.5',
        cfg_visual_fail: 'on',
      }),
    });
    assert.equal(r.statusCode, 302, r.body);
    checkId = (r.headers.location as string).split('/').pop()!;
    const org = (await q(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await q(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
    ruleId = (
      await q(
        `INSERT INTO alert_rules (name, kind, consecutive, channel_id, org_id) SELECT 'down','consecutive_failures',1,id,$1 FROM alert_channels RETURNING id`,
        [org],
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  const post = async () => {
    await leaseUntil(ctx, pendingJobs as never, 'shop');
    const job = pendingJobs.splice(
      pendingJobs.findIndex((j) => j.check.slug === 'shop'),
      1,
    )[0];
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT,
      payload: {
        job_id: job.job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 900,
        steps: { Open: 400 },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const uid = `job-${job.job_id}`;
    const agent = (await q('SELECT agent_uuid FROM runs WHERE uid = $1', [uid])).rows[0].agent_uuid;
    return { job, uid, agent };
  };
  const upload = (jobId: number, png: Buffer) =>
    tarOf({ 'test-results/case-a/0020-checkout.png': png }).then((body) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/v1/agent/results/${jobId}/artifacts`,
        headers: { ...AGENT, 'content-type': 'application/gzip' },
        payload: body,
      }),
    );
  const firing = async (agent: string) => {
    await q(
      `INSERT INTO alert_state (rule_id, check_id, agent_id, state, since) VALUES ($1,$2,$3,'firing', now() - interval '1 hour')
       ON CONFLICT (rule_id, check_id, agent_id) DO UPDATE SET state = 'firing'`,
      [ruleId, checkId, agent],
    );
  };

  it('holds the evaluation until the pictures are in, and a changed picture never sends "resolved"', async () => {
    const base = await post();
    await upload(base.job.job_id, encodePng(solid(200, 100))); // the first picture is the baseline
    await firing(base.agent);
    sent.length = 0;
    const r = await post();
    assert.equal(
      (await q('SELECT 1 FROM pending_evals WHERE uid = $1', [r.uid])).rowCount,
      1,
      'waiting for its pictures',
    );
    assert.equal(sent.length, 0, 'nothing is said while the result can still change');
    const changed = solid(200, 100);
    for (let y = 20; y < 50; y++)
      for (let x = 20; x < 80; x++) changed.data.set([20, 20, 120, 255], (y * 200 + x) * 4);
    assert.equal((await upload(r.job.job_id, encodePng(changed))).statusCode, 200);
    assert.equal(
      (await q('SELECT status FROM runs WHERE uid = $1', [r.uid])).rows[0].status,
      'failed',
    );
    assert.equal((await q('SELECT 1 FROM pending_evals WHERE uid = $1', [r.uid])).rowCount, 0);
    assert.ok(
      !sent.some((b) => /resolved|recover|"state":"ok"/i.test(b)),
      'no recovery was sent for a run that failed',
    );
    assert.equal(
      (await q('SELECT state FROM alert_state WHERE rule_id = $1', [ruleId])).rows[0].state,
      'firing',
    );
  });

  it('evaluates after the wait when the pictures never arrive', async () => {
    const r = await post();
    await firing(r.agent);
    sent.length = 0;
    assert.equal(
      await pendingTick({ db: ctx.db, cfg: ctx.cfg, dns: fakeDns, fetch: undefined } as never),
      0,
      'not yet due',
    );
    await q(`UPDATE pending_evals SET due_at = now() - interval '1 second'`);
    assert.equal(
      await pendingTick({
        db: ctx.db,
        cfg: ctx.cfg,
        dns: fakeDns,
        fetch: (async (_u: string, init: { body: string }) => {
          sent.push(init.body);
          return { ok: true, status: 200 };
        }) as never,
      }),
      1,
    );
    assert.equal(
      (await q('SELECT state FROM alert_state WHERE rule_id = $1', [ruleId])).rows[0].state,
      'ok',
      'the pass counts once the wait is over',
    );
    assert.ok(sent.length >= 1, 'and the recovery is sent then');
  });
});
