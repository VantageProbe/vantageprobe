/// <reference lib="dom" />
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, type TestCtx } from '../helpers';

// The Run now page in a real browser: what it says while it waits, that it can be cancelled, and that it never stays on the page once the test is over.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

describe('Run now, in a browser', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let checkId = '';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const open = async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1100, height: 800 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    page.on('console', (m: any) => m.type() === 'error' && errors.push(m.text()));
    return { page, context, errors };
  };
  const agentJob = async () => {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    return r.statusCode === 200 ? r.json() : null;
  };
  const clear = () => q(`UPDATE jobs SET status = 'done' WHERE status IN ('pending', 'leased')`);

  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    checkId = (await q(`SELECT id FROM checks WHERE slug = 'shop'`)).rows[0].id;
    await q(`UPDATE agents SET last_seen = now()`);
  });
  after(async () => {
    await browser?.close();
    await ctx.close();
  });

  it('shows a test waiting, says what it is waiting for, and cancels it from the page', async () => {
    await clear();
    const { page, context, errors } = await open();
    await page.goto(`${base}/checks/${checkId}`);
    await page.click('form[action$="/run-now"] button');
    await page.waitForSelector('.livecard');
    assert.match((await page.textContent('.lstate')) ?? '', /Waiting for the agent/);
    const cancel = page.locator('.lcancel');
    await cancel.waitFor();
    assert.equal(await cancel.isVisible(), true);
    await cancel.click();
    await page.waitForFunction(
      () => /Cancelled/.test(document.querySelector('.lstate')?.textContent ?? ''),
      null,
      { timeout: 8000 },
    );
    assert.equal(await page.locator('.lcancel').isVisible(), false, 'nothing left to cancel');
    assert.match((await page.textContent('#livebanner')) ?? '', /Cancelled/);
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM jobs WHERE status IN ('pending','leased')`)).rows[0]
        .n,
      0,
    );
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('leaves the page for the result as soon as the test is over, even after a long wait, even from a background tab', async () => {
    await clear();
    const { page, context, errors } = await open();
    await page.goto(`${base}/checks/${checkId}`);
    await page.click('form[action$="/run-now"] button');
    await page.waitForSelector('.livecard');
    const job = await agentJob();
    assert.ok(job?.manual, 'the agent is told it is a test');
    await page.waitForFunction(
      () => /Running/.test(document.querySelector('.lstate')?.textContent ?? ''),
      null,
      { timeout: 8000 },
    );
    const post = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 12,
      },
    });
    assert.equal(post.statusCode, 200);
    await page.waitForURL(new RegExp(`/runs/job-${job.job_id}|/checks/${checkId}\\?`), {
      timeout: 8000,
    });
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('is not abandoned after three minutes: it keeps following a test that is still going', async () => {
    await clear();
    const { page, context } = await open();
    await page.clock.install();
    await page.goto(`${base}/checks/${checkId}`);
    await page.click('form[action$="/run-now"] button');
    await page.waitForSelector('.livecard');
    const job = await agentJob();
    await page.clock.fastForward(200_000);
    await page.waitForTimeout(300);
    assert.match((await page.textContent('#livebanner')) ?? '', /Still going after three minutes/);
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 12,
      },
    });
    await page.clock.fastForward(3000);
    await page.waitForURL(/\/runs\/|\/checks\/[0-9a-f-]+\?/, { timeout: 8000 });
    await context.close();
  });
});
