import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { ADMIN, enc, form, leaseUntil, makeApp, runPage } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { encodePng, type Raster } from '../src/png';
import { assertHas } from './dom';

type Ctx = Awaited<ReturnType<typeof makeApp>>;
const AGENT = { authorization: 'Bearer syn_testtoken_local' };

const solid = (w: number, h: number, c: [number, number, number] = [250, 250, 250]): Raster => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([...c, 255], i * 4);
  return { width: w, height: h, data };
};
const blot = (r: Raster, x0: number, y0: number, w: number, h: number) => {
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++) r.data.set([20, 20, 120, 255], (y * r.width + x) * 4);
  return r;
};

async function tarOf(files: Record<string, Buffer | string>): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-vis-'));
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

describe('visual comparison of screenshots', () => {
  let ctx: Ctx;
  const slug = 'shop';
  let checkId = '';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);

  before(async () => {
    ctx = await makeApp();
    await q('UPDATE agents SET browser = true');
    const mk = async (fields: Record<string, string>) => {
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/checks',
        headers: { ...ADMIN, ...form },
        payload: enc({
          interval_seconds: '60',
          timeout_seconds: '60',
          enabled: 'on',
          all_agents: 'on',
          type: 'browser',
          target: 'https://shop.example.com',
          cfg_spec: 'a.spec.ts',
          ...fields,
        }),
      });
      assert.equal(r.statusCode, 302, r.body);
      return r.headers.location as string;
    };
    checkId = (
      await mk({
        name: 'Shop',
        slug,
        cfg_visual: 'on',
        cfg_visual_set: '1',
        cfg_visual_tolerance: '0.5',
        cfg_visual_fail: 'on',
      })
    )
      .split('/')
      .pop()!;
    await mk({ name: 'Plain', slug: 'plain' });
    await mk({
      name: 'Lenient',
      slug: 'lenient',
      cfg_visual: 'on',
      cfg_visual_set: '1',
      cfg_visual_tolerance: '0.5',
    }); // the "fail the run" box left unticked
  });
  after(async () => {
    await ctx.close();
  });

  const pending: { job_id: number; check: { slug: string } }[] = [];
  /** One run of a check: the result, then an evidence upload holding these pictures. */
  async function runWith(
    checkSlug: string,
    shots: Record<string, Buffer | string>,
    extraFiles: Record<string, Buffer | string> = {},
  ) {
    await leaseUntil(ctx, pending as never, checkSlug);
    const at = pending.findIndex((j) => j.check.slug === checkSlug);
    assert.ok(at >= 0, 'a job for ' + checkSlug);
    const job = pending.splice(at, 1)[0];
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
    const files: Record<string, Buffer | string> = { ...extraFiles };
    for (const [name, png] of Object.entries(shots)) files[`test-results/case-a/${name}.png`] = png;
    const up = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${job.job_id}/artifacts`,
      headers: { ...AGENT, 'content-type': 'application/gzip' },
      payload: await tarOf(files),
    });
    assert.equal(up.statusCode, 200, up.body);
    const uid = `job-${job.job_id}`;
    return {
      uid,
      body: up.json() as { visual?: { name: string; status: string; diff_pct: number | null }[] },
      run: async () => (await q('SELECT status, error FROM runs WHERE uid = $1', [uid])).rows[0],
    };
  }
  const page = encodePng(solid(200, 100));

  it('keeps the first picture under a name as the baseline and passes the run', async () => {
    const r = await runWith(slug, { '0020-checkout': page });
    assert.deepEqual(r.body.visual, [{ name: '0020-checkout', status: 'new', diff_pct: null }]);
    assert.equal((await r.run()).status, 'passed');
    const b = (
      await q('SELECT width, height, source_run FROM visual_baselines WHERE check_id = $1', [
        checkId,
      ])
    ).rows;
    assert.deepEqual([b.length, b[0].width, b[0].height, b[0].source_run], [1, 200, 100, r.uid]);
  });

  it('matches an unchanged picture and one inside the tolerance, and ignores failure pictures and copies', async () => {
    const small = encodePng(blot(solid(200, 100), 0, 0, 5, 5)); // 25 of 20,000 pixels = 0.125%, under the 0.5% tolerance
    const r = await runWith(
      slug,
      { '0020-checkout': small },
      {
        'test-results/case-a/99-failure.png': page,
        'test-results/case-a/attachments/0020-checkout-abc123.png': page,
        'test-results/case-a/film-100-1.png': page,
      },
    );
    assert.deepEqual(
      r.body.visual!.map((v) => [v.name, v.status]),
      [['0020-checkout', 'match']],
      'one picture compared; the failure picture, the film frame and the report copy are not',
    );
    assert.equal(r.body.visual![0].diff_pct, 0.125);
    assert.equal((await r.run()).status, 'passed');
    const row = (await q('SELECT diff, changed_px FROM visual_results WHERE run_uid = $1', [r.uid]))
      .rows[0];
    assert.equal(row.changed_px, 25);
    assert.ok(row.diff, 'the changes are drawn even when they are allowed');
  });

  it('fails the run when a picture changes more than the tolerance, and keeps a picture of what changed', async () => {
    const changed = encodePng(blot(solid(200, 100), 20, 20, 60, 30)); // 9%
    const r = await runWith(slug, { '0020-checkout': changed });
    assert.deepEqual(
      r.body.visual!.map((v) => [v.name, v.status, v.diff_pct]),
      [['0020-checkout', 'diff', 9]],
    );
    const run = await r.run();
    assert.equal(run.status, 'failed');
    assert.match(run.error, /Visual change in "0020-checkout": 9% of its pixels changed/);
    assert.equal(
      (await q('SELECT status FROM run_latest WHERE uid = $1', [r.uid])).rows[0].status,
      'failed',
      'the overview sees it',
    );
    const diff = await ctx.app.inject({
      method: 'GET',
      url: `/artifacts/${r.uid}/visual/0020-checkout.diff.png`,
      headers: ADMIN,
    });
    assert.equal(diff.statusCode, 200);
    assert.equal(diff.headers['content-type'], 'image/png');

    const detail = await runPage(ctx.app, r.uid);
    assert.match(detail.body, /Visual comparison/);
    assert.match(detail.body, /9% of the pixels changed/);
    assert.match(detail.body, /Accept as the new baseline/);
    assertHas(detail.body, '.vsl');
    assert.match(detail.body, /What changed/);
    const base = await ctx.app.inject({
      method: 'GET',
      url: `/runs/${r.uid}/visual/baseline.png?name=0020-checkout`,
      headers: ADMIN,
    });
    assert.equal(base.statusCode, 200);
    assert.equal(base.headers['content-type'], 'image/png');
    assert.ok(base.rawPayload.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71])));
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/runs/${r.uid}/visual/baseline.png?name=nope`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
  });

  it('accepting a change replaces the baseline, and the next run matches it', async () => {
    const changed = encodePng(blot(solid(200, 100), 20, 20, 60, 30));
    const bad = await runWith(slug, { '0020-checkout': changed });
    assert.equal((await bad.run()).status, 'failed');
    const acc = await ctx.app.inject({
      method: 'POST',
      url: `/runs/${bad.uid}/visual/accept`,
      headers: { ...ADMIN, ...form },
      payload: enc({ name: '0020-checkout' }),
    });
    assert.equal(acc.statusCode, 302);
    assert.match(String(acc.headers.location), /ok=Accepted/);
    const b = (
      await q(
        'SELECT source_run, accepted_by FROM visual_baselines WHERE check_id = $1 AND name = $2',
        [checkId, '0020-checkout'],
      )
    ).rows[0];
    assert.equal(b.source_run, bad.uid);
    assert.ok(b.accepted_by);
    const next = await runWith(slug, { '0020-checkout': changed });
    assert.deepEqual(
      next.body.visual!.map((v) => v.status),
      ['match'],
    );
    assert.equal((await next.run()).status, 'passed');
    const miss = await ctx.app.inject({
      method: 'POST',
      url: `/runs/${bad.uid}/visual/accept`,
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'not-a-picture' }),
    });
    assert.match(String(miss.headers.location), /err=/);
  });

  it('calls a different size a change', async () => {
    const r = await runWith(slug, { '0020-checkout': encodePng(solid(200, 140)) });
    assert.deepEqual(
      r.body.visual!.map((v) => [v.status, v.diff_pct]),
      [['size', 100]],
    );
    assert.match((await r.run()).error, /changed size/);
    const detail = await runPage(ctx.app, r.uid);
    assert.match(detail.body, /200×140, the baseline 200×100/);
  });

  it('records but does not fail when the check says not to, and skips pictures it cannot read', async () => {
    await runWith('lenient', { start: page });
    const r = await runWith('lenient', {
      start: encodePng(blot(solid(200, 100), 0, 0, 100, 60)),
      broken: 'this is not a png file at all, only text',
    });
    const by = Object.fromEntries(r.body.visual!.map((v) => [v.name, v.status]));
    assert.equal(by.start, 'diff');
    assert.equal(by.broken, 'skipped');
    assert.equal((await r.run()).status, 'passed', 'fail_on is off');
    assert.match(
      (await q(`SELECT note FROM visual_results WHERE run_uid = $1 AND name = 'broken'`, [r.uid]))
        .rows[0].note,
      /not a PNG/,
    );
  });

  it('does nothing for a check that did not ask for it', async () => {
    const r = await runWith('plain', { a: page });
    assert.equal(r.body.visual, undefined);
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM visual_results WHERE run_uid = $1', [r.uid])).rows[0]
        .n,
      0,
    );
  });

  it('keeps at most 25 baselines per check and agent', async () => {
    const shots: Record<string, Buffer> = {};
    const tiny = encodePng(solid(4, 4));
    for (let i = 0; i < 30; i++) shots[`many-${String(i).padStart(2, '0')}`] = tiny;
    const r = await runWith('lenient', shots);
    const n = (
      await q(
        `SELECT count(*)::int AS n FROM visual_baselines b JOIN checks c ON c.id = b.check_id WHERE c.slug = 'lenient'`,
      )
    ).rows[0].n;
    assert.equal(n, 25);
    assert.ok(r.body.visual!.some((v) => v.status === 'skipped'));
  });

  it('is cleaned up with the check', async () => {
    await q('DELETE FROM checks WHERE id = $1', [checkId]);
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM visual_baselines WHERE check_id = $1', [checkId]))
        .rows[0].n,
      0,
    );
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM visual_results WHERE check_id = $1', [checkId]))
        .rows[0].n,
      0,
    );
  });
});
