import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addCheckVia, ADMIN, makeApp, runCheck, type TestCtx } from './helpers';
import {
  composeReport,
  loadViewer,
  reportData,
  traceViewerFile,
  type Viewer,
} from '../src/reportviewer';

const DATA = 'data:application/zip;base64,UEsDBBQAAAAIAAAAAAAAAAAAAAAAAAAAAAAFAAAAAA==';
const MARK = '<template id="playwrightReportBase64">';
const EVIL = '<script>fetch("/settings/users",{method:"POST"})</script>';

describe('the Playwright report from a run', () => {
  const v = loadViewer() as Viewer;
  let ctx: TestCtx;
  let uid = '';
  const put = (rel: string, body: string) => {
    const f = path.join(ctx.cfg.artifactDir, uid, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  };
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Rep', slug: 'rep', interval_seconds: '60' });
    uid = await runCheck(ctx, 'rep', {});
  });
  after(async () => {
    await ctx.close();
  });

  it('finds the viewer this install ships', () => assert.ok(v, 'tests/node_modules or VIEWER_DIR'));

  it('takes only the data from the agent file, never its code', () => {
    const agent = `${v.shell}${EVIL}${MARK}${DATA}</template>`;
    const page = composeReport(v, agent)!;
    assert.ok(page.includes(DATA));
    assert.ok(!page.includes(EVIL), 'a script the agent added outside the data is not served');
    assert.ok(page.includes(v.script), 'the viewer is the shipped one');
  });

  it('refuses a report whose data is not plain base64, or that another viewer made', () => {
    assert.equal(
      reportData(`${MARK}data:application/zip;base64,AA"><script>x</script>${'</template>'}`),
      null,
    );
    assert.equal(reportData(`${MARK}javascript:alert(1)</template>`), null);
    assert.equal(
      composeReport(v, `<html><script type="module">other()</script>${MARK}${DATA}</template>`),
      null,
    );
  });

  it('serves a report from the shipped viewer, without anything else the agent put in the file', async () => {
    put('html/index.html', `${v.shell}${EVIL}${MARK}${DATA}</template>`);
    const r = await get(`/artifacts/${uid}/html/index.html`);
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-security-policy']), /^frame-ancestors/);
    assert.ok(!r.body.includes(EVIL));
    assert.ok(r.body.includes(DATA));
  });

  it('serves a report it does not recognise under a sandbox', async () => {
    put('html/index.html', `<h1>mine</h1>${EVIL}`);
    const r = await get(`/artifacts/${uid}/html/index.html`);
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-security-policy']), /^sandbox /);
    assert.ok(!/allow-same-origin/.test(String(r.headers['content-security-policy'])));
  });

  it("serves the trace viewer from the shipped copy and the run's own files under a sandbox", async () => {
    put('html/trace/index.html', `<h1>agent trace page</h1>${EVIL}`);
    put('html/data/a.html', `<h1>attachment</h1>${EVIL}`);
    const t = await get(`/artifacts/${uid}/html/trace/index.html`);
    assert.equal(t.statusCode, 200);
    assert.ok(!t.body.includes('agent trace page'));
    assert.match(String(t.headers['content-security-policy']), /^frame-ancestors/);
    const sw = await get(`/artifacts/${uid}/html/trace/sw.bundle.js`);
    assert.equal(sw.statusCode, 200);
    assert.match(String(sw.headers['content-type']), /javascript/);
    const a = await get(`/artifacts/${uid}/html/data/a.html`);
    assert.match(String(a.headers['content-security-policy']), /^sandbox /);
  });

  it('never reads outside the trace viewer folder', async () => {
    for (const rel of ['../htmlReport/report.js', '..%2fx', '.hidden', 'a//b', '/etc/passwd'])
      assert.equal(traceViewerFile(v, rel), null, rel);
    assert.equal(
      (await get(`/artifacts/${uid}/html/trace/..%2f..%2fhtmlReport%2freport.js`)).statusCode,
      404,
    );
  });
});
