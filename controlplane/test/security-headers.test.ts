import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADMIN, makeApp, type TestCtx } from './helpers';

describe('security headers', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });

  it('every response says how it may be framed, sniffed and referred', async () => {
    for (const url of ['/', '/checks', '/login', '/healthz', '/api/v1/org/checks']) {
      const res = await get(url);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', url);
      assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN', url);
      assert.equal(res.headers['referrer-policy'], 'same-origin', url);
      assert.match(String(res.headers['permissions-policy']), /camera=\(\)/, url);
    }
  });

  it('sandboxes evidence a browser could run, and leaves the test report working', async () => {
    const uid = 'job-424242';
    const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('hdr','Hdr','http','https://x.test',60,$1)`,
      [org],
    );
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms)
       SELECT $1, $1, now(), c.id, $2, a.id, a.name, 't', 'failed', 1 FROM checks c, agents a WHERE c.slug = 'hdr' LIMIT 1`,
      [uid, org],
    );
    const dir = path.join(ctx.cfg.artifactDir, uid);
    fs.mkdirSync(path.join(dir, 'html'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'page.html'), '<script>alert(1)</script>');
    fs.writeFileSync(
      path.join(dir, 'drawing.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    );
    fs.writeFileSync(path.join(dir, 'html', 'index.html'), '<html>report</html>');
    for (const f of ['page.html', 'drawing.svg']) {
      const res = await get(`/artifacts/${uid}/${f}`);
      assert.equal(res.statusCode, 200, f);
      assert.match(String(res.headers['content-security-policy']), /^sandbox\b/, f);
      assert.doesNotMatch(String(res.headers['content-security-policy']), /allow-same-origin/, f);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', f);
    }
    // a report the agent wrote is only shown through the server's own viewer (reportviewer.test.ts); anything else under html/ is plain evidence
    const report = await get(`/artifacts/${uid}/html/index.html`);
    assert.equal(report.statusCode, 200);
    assert.match(String(report.headers['content-security-policy']), /^sandbox\b/);
  });
});
