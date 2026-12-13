import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { evidenceTick, storageReport } from '../src/storage';
import { evidenceFor } from '../src/evidence';
import { kindOf, summarize } from '../src/evidencekinds';

describe('evidence kinds', () => {
  it('names a file by what it is, media first', () => {
    assert.equal(kindOf('test-results/x/video.webm'), 'video');
    assert.equal(kindOf('html/data/abc.webm'), 'video', 'a copy in the report is still a video');
    assert.equal(kindOf('test-results/x/trace.zip'), 'trace');
    assert.equal(kindOf('shots/01-home.PNG'), 'screenshot');
    assert.equal(kindOf('html/trace/assets/app-ABC.js'), 'viewer');
    assert.equal(kindOf('html/index.html'), 'report');
    assert.equal(kindOf('html/data/notes.md'), 'report');
    assert.equal(kindOf('metrics/runs.jsonl'), 'other');
  });

  it('counts a file as repeated only when another run holds the same name and size', () => {
    const t = Object.fromEntries(
      summarize([
        { name: 'html/trace/assets/app-A.js', size: 5000 },
        { name: 'html/trace/assets/app-A.js', size: 5000 }, // same name and size: repeated
        { name: 'html/trace/assets/app-A.js', size: 5001 }, // same name, different content
        { name: 'html/index.html', size: 3000 },
        { name: 'html/index.html', size: 3000 },
        { name: 'tiny.txt', size: 10 },
        { name: 'tiny.txt', size: 10 }, // too small to count
      ]).map((k) => [k.kind, k]),
    );
    assert.deepEqual([t.viewer.bytes, t.viewer.files, t.viewer.dupBytes], [15001, 3, 5000]);
    assert.deepEqual([t.report.bytes, t.report.dupBytes], [6000, 3000]);
    assert.equal(t.other.dupBytes, 0);
  });
});

// text that compresses like real code does (about half), not to nothing
const noise = (n: number, seed: number) => {
  let x = seed;
  let out = '';
  while (out.length < n) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out += x.toString(36);
  }
  return Buffer.from(out.slice(0, n));
};

describe('what stored evidence is made of', () => {
  let ctx: TestCtx;
  let org: string, checkId: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  const run = async (uid: string) => {
    const store = evidenceFor(ctx.cfg);
    const d = await store.scratch();
    await fsp.mkdir(path.join(d, 'html', 'trace', 'assets'), { recursive: true });
    await fsp.mkdir(path.join(d, 'test-results'), { recursive: true });
    // the same viewer file in every run, a different report page, one video and one picture per run
    await fsp.writeFile(path.join(d, 'html', 'trace', 'assets', 'app-HASH.js'), noise(9000, 1));
    await fsp.writeFile(path.join(d, 'html', 'index.html'), noise(3000 + uid.length, uid.length));
    await fsp.writeFile(
      path.join(d, 'test-results', 'video.webm'),
      Buffer.alloc(7000 + uid.length, 1),
    );
    await fsp.writeFile(
      path.join(d, 'test-results', 'shot.png'),
      Buffer.alloc(2000 + uid.length, 2),
    );
    await store.put(uid, d);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status) VALUES ($1,$1,now(),$2,$3,'x','failed')`,
      [uid, checkId, org],
    );
  };

  it('measures bytes by kind and how much repeats across runs', async () => {
    await run('job-k1');
    await run('job-k22');
    await run('job-k333');
    await evidenceTick(ctx.db, ctx.cfg);
    const rows = Object.fromEntries(
      (await ctx.db.query(`SELECT kind, bytes, files, dup_bytes FROM storage_kinds`)).rows.map(
        (r) => [r.kind, { bytes: Number(r.bytes), files: r.files, dup: Number(r.dup_bytes) }],
      ),
    );
    // text is stored compressed, so the viewer file and the page are smaller on disk than written: compare relations, not sizes
    assert.equal(rows.viewer.files, 3);
    assert.equal(rows.report.files, 3);
    assert.equal(rows.video.bytes, 3 * 7000 + 6 + 7 + 8, 'media is stored as it was');
    assert.equal(rows.screenshot.files, 3);
    assert.ok(
      rows.viewer.dup > 0 && rows.viewer.dup === rows.viewer.bytes - rows.viewer.bytes / 3,
      'two of the three viewer copies repeat',
    );
    assert.equal(rows.video.dup, 0, 'every video differs in size');
    assert.equal(rows.other.files, 0);
  });

  it('is not listed again within six hours', async () => {
    const before = (await ctx.db.query(`SELECT max(taken_at) AS t FROM storage_kinds`)).rows[0].t;
    await run('job-k4444');
    await evidenceTick(ctx.db, ctx.cfg);
    assert.equal(
      (await ctx.db.query(`SELECT max(taken_at) AS t FROM storage_kinds`)).rows[0].t.getTime(),
      before.getTime(),
    );
    assert.equal(
      (await ctx.db.query(`SELECT files FROM storage_kinds WHERE kind = 'video'`)).rows[0].files,
      3,
    );
    await ctx.db.query(`UPDATE storage_kinds SET taken_at = now() - interval '7 hours'`);
    await evidenceTick(ctx.db, ctx.cfg);
    assert.equal(
      (await ctx.db.query(`SELECT files FROM storage_kinds WHERE kind = 'video'`)).rows[0].files,
      4,
    );
  });

  it('shows the breakdown to site administrators only, with the repeated share', async () => {
    const rep = await storageReport(ctx.db, ctx.cfg, true, org);
    assert.ok(rep.kinds && rep.kinds.length === 6);
    assert.equal(await storageReport(ctx.db, ctx.cfg, false, org).then((r) => r.kinds), null);
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/settings?tab=storage', headers: ADMIN })
    ).body;
    assert.match(page, /What evidence is made of/);
    assert.match(page, /Report viewer app/);
    assert.match(page, /files with the same name and size as one in another run/);
  });
});
