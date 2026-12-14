import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { evidenceTick, storageReport } from '../src/storage';
import { growthPerDay, warningsFor, type Facts } from '../src/storagehealth';
import { metricsText } from '../src/metrics';

const GB = 1024 ** 3;
const facts = (over: Partial<Facts> = {}): Facts => ({
  evidenceBytes: 0,
  capBytes: 0,
  evidencePerDay: null,
  daysToCap: null,
  disk: null,
  orphans: null,
  missingEvidence: null,
  teams: [],
  ...over,
});

describe('storage health: forecast and warnings', () => {
  it('fits growth through the points and needs three of them', () => {
    assert.equal(
      growthPerDay([
        { day: 1, value: 10 },
        { day: 2, value: 20 },
      ]),
      null,
    );
    assert.equal(growthPerDay([1, 2, 3, 4].map((d) => ({ day: d, value: 100 + 50 * d }))), 50);
    assert.equal(
      growthPerDay([1, 1, 1].map((d) => ({ day: d, value: d }))),
      null,
      'no spread in time',
    );
  });

  it('says nothing when storage is healthy, and names what is wrong otherwise', () => {
    assert.deepEqual(warningsFor(facts({ evidenceBytes: 1 * GB, capBytes: 100 * GB })), []);
    const w = warningsFor(
      facts({
        evidenceBytes: 85 * GB,
        capBytes: 100 * GB,
        disk: { free: 2 * GB, total: 100 * GB },
        missingEvidence: 3,
        teams: [{ name: 'Net ops', bytes: 9 * GB, quotaGb: 10 }],
      }),
    );
    assert.equal(w.length, 4);
    assert.match(w[0], /free on the disk/);
    assert.match(w.join('\n'), /85% of its 100\.0 GB cap/);
    assert.match(w.join('\n'), /Net ops uses 90% of its 10 GB evidence quota/);
    assert.match(w.join('\n'), /3 recent runs should have a report/);
    assert.match(
      warningsFor(
        facts({ evidenceBytes: GB, capBytes: 100 * GB, evidencePerDay: 10 * GB, daysToCap: 9.4 }),
      )[0],
      /reaches its cap in 9 days/,
    );
  });
});

describe('storage health: snapshots, quotas, integrity', () => {
  let ctx: TestCtx;
  let main: string, other: string, checkId: string;
  const mk = async (uid: string, org: string, ageDays: number, size: number, report = false) => {
    const d = path.join(ctx.cfg.artifactDir, uid);
    await fsp.mkdir(d, { recursive: true });
    await fsp.writeFile(path.join(d, 'f.bin'), Buffer.alloc(size));
    const t = new Date(Date.now() - ageDays * 3600_000);
    await fsp.utimes(d, t, t);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status, report_path) VALUES ($1,$1,$3,$2,$4,'site','failed',$5)`,
      [uid, checkId, t, org, report ? `${uid}/html/index.html` : null],
    );
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    main = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    other = (
      await ctx.db.query(
        `INSERT INTO orgs (slug, name) VALUES ('hlth', 'Health team') RETURNING id`,
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('records evidence per team, counts orphans, and flags runs whose evidence is gone', async () => {
    await mk('job-m1', main, 5, 1000);
    await mk('job-m2', main, 4, 2000);
    await mk('job-o1', other, 3, 4000);
    await mk('job-gone', main, 2, 10, true); // says it has a report ...
    await fsp.rm(path.join(ctx.cfg.artifactDir, 'job-gone'), { recursive: true }); // ... and the store lost it
    await fsp.mkdir(path.join(ctx.cfg.artifactDir, 'job-nobody'));
    await fsp.writeFile(path.join(ctx.cfg.artifactDir, 'job-nobody', 'f.bin'), Buffer.alloc(500));
    await evidenceTick(ctx.db, ctx.cfg);
    const use = Object.fromEntries(
      (
        await ctx.db.query(`SELECT org_id, evidence_bytes, evidence_runs FROM storage_usage`)
      ).rows.map((r) => [r.org_id, [Number(r.evidence_bytes), r.evidence_runs]]),
    );
    assert.deepEqual(use[main], [3000, 2]);
    assert.deepEqual(use[other], [4000, 1]);
    const site = (await ctx.db.query(`SELECT * FROM storage_site`)).rows[0];
    assert.equal(Number(site.evidence_bytes), 7500, 'teams plus the orphan');
    assert.equal(site.missing_evidence, 1);
    assert.deepEqual(
      [site.orphan_runs, Number(site.orphan_bytes)],
      [1, 500],
      'a folder no run points to',
    );
    assert.ok(Number(site.disk_total_bytes) > 0, 'the evidence folder disk is measured');
    assert.ok(Number(site.db_bytes) > 0);
    const rep = await storageReport(ctx.db, ctx.cfg, true, main);
    assert.equal(rep.teamEvidenceBytes, 3000);
    assert.equal(rep.missingEvidence, 1);
    assert.ok(rep.warnings.some((w) => /1 recent run should have a report/.test(w)));
    assert.deepEqual(
      rep.teams!.filter((t) => t.bytes).map((t) => [t.slug, t.bytes]),
      [
        ['hlth', 4000],
        ['main', 3000],
      ],
    );
    const mine = await storageReport(ctx.db, ctx.cfg, false, main);
    assert.equal(mine.teams, null, 'only site admins see every team');
  });

  it('trims only the over-quota team, oldest first, down to 90%', async () => {
    await ctx.db.query(`UPDATE orgs SET evidence_quota_gb = 0.1 WHERE id = $1`, [main]); // 107374182 bytes
    const quota = Math.round(0.1 * GB);
    await mk('job-q1', main, 9, Math.round(quota * 0.5));
    await mk('job-q2', main, 8, Math.round(quota * 0.5));
    await mk('job-q3', main, 1, Math.round(quota * 0.2));
    await evidenceTick(ctx.db, ctx.cfg);
    const left = new Set(await fsp.readdir(ctx.cfg.artifactDir));
    assert.ok(!left.has('job-q1'), 'the oldest of the team is removed');
    assert.ok(left.has('job-q3'), 'the newest stays');
    assert.ok(left.has('job-o1'), 'another team is not touched');
    const after = Number(
      (
        await ctx.db.query(
          `SELECT evidence_bytes FROM storage_usage WHERE org_id = $1 AND day = (now() AT TIME ZONE 'UTC')::date`,
          [main],
        )
      ).rows[0].evidence_bytes,
    );
    assert.ok(after <= quota * 0.9 + 3000, `team is at ${after}, under 90% of its quota`);
    // trimmed on purpose is not reported as lost
    assert.equal(
      (await ctx.db.query(`SELECT missing_evidence FROM storage_site`)).rows[0].missing_evidence,
      1,
      'only the genuinely lost one',
    );
  });

  it('sets and clears a team quota from the settings page, for site admins only', async () => {
    const post = (headers: Record<string, string>, body: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url: '/settings/storage/quota',
        headers: { ...headers, ...form },
        payload: enc(body),
      });
    const q = async () =>
      (await ctx.db.query(`SELECT evidence_quota_gb AS q FROM orgs WHERE id = $1`, [other])).rows[0]
        .q;
    assert.equal((await post(ADMIN, { team: other, quota_gb: '2.5' })).statusCode, 302);
    assert.equal(Number(await q()), 2.5);
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/settings?tab=storage', headers: ADMIN })
    ).body;
    assert.match(page, /Evidence by team/);
    assert.match(page, /Health team/);
    assert.match(page, /name="quota_gb" value="2.5"/);
    for (const bad of ['abc', '-1', '0', '99999999'])
      await post(ADMIN, { team: other, quota_gb: bad });
    assert.equal(Number(await q()), 2.5, 'bad values are refused');
    await post(ADMIN, { team: other, quota_gb: '' });
    assert.equal(await q(), null, 'empty means no limit');
    const v = await post(VIEWER, { team: other, quota_gb: '1' });
    assert.ok(v.statusCode === 403 || v.statusCode === 302);
    assert.equal(await q(), null, 'a viewer cannot set it');
    const audit = (
      await ctx.db.query(`SELECT action FROM audit_log WHERE action = 'storage.quota'`)
    ).rowCount;
    assert.ok((audit ?? 0) >= 2, 'quota changes are audited');
  });

  it('publishes storage numbers for Prometheus', async () => {
    const text = await metricsText(ctx.db, null);
    assert.match(text, /vantageprobe_evidence_bytes\{team="hlth"\} 4000/);
    assert.match(text, /vantageprobe_storage_db_bytes\{\} \d+/);
    assert.match(text, /vantageprobe_storage_disk_free_bytes\{\} \d+/);
    assert.match(text, /vantageprobe_storage_missing_evidence\{\} 1/);
    assert.match(text, /vantageprobe_evidence_quota_bytes\{team="main"\}/);
    const own = await metricsText(ctx.db, other);
    assert.doesNotMatch(own, /team="main"/);
    assert.doesNotMatch(
      own,
      /vantageprobe_storage_db_bytes/,
      'site numbers stay out of a team view',
    );
  });
});
