import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers';
import { deadman, deadmanTick } from '../src/deadman';
import { validateConfig } from '../src/config';
import { testConfig } from './helpers';

const cfg = { deadmanUrl: 'https://ping.test/abc', deadmanMaxBacklogSeconds: 600 };

test('calls out while healthy, stays quiet when a job has waited too long or the call fails', async () => {
  const ctx = await makeApp();
  const db = ctx.db;
  try {
    const calls: string[] = [];
    const ok = (async (u: string) => {
      calls.push(u);
      return new Response('ok');
    }) as unknown as typeof fetch;
    assert.equal(await deadmanTick(db, cfg, ok), 'sent');
    assert.deepEqual(calls, ['https://ping.test/abc']);
    assert.ok(deadman.lastOk > 0);

    assert.equal(await deadmanTick(db, { ...cfg, deadmanUrl: '' }, ok), 'off');
    assert.equal(calls.length, 1);

    const bad = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    assert.equal(await deadmanTick(db, cfg, bad), 'failed');
    assert.match(deadman.lastReason, /HTTP 500/);

    // a job nobody has picked up for ten minutes: the system is not doing its job, so no call goes out
    const ag = (await db.query('SELECT id, org_id FROM agents LIMIT 1')).rows[0];
    const c = (
      await db.query(
        `INSERT INTO checks (org_id, slug, name, type, target, interval_seconds, timeout_seconds, enabled, config)
         VALUES ($1,'dm','dm','http','https://example.com',300,30,true,'{}') RETURNING id`,
        [ag.org_id],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO jobs (check_id, agent_id, scheduled_for) VALUES ($1, $2, now() - interval '20 minutes')`,
      [c, ag.id],
    );
    assert.equal(await deadmanTick(db, cfg, ok), 'withheld');
    assert.equal(calls.length, 1);
    assert.match(deadman.lastReason, /waited/);
  } finally {
    await ctx.close();
  }
});

test('DEADMAN_URL must be a web address', () => {
  assert.throws(() => validateConfig(testConfig({ deadmanUrl: 'ftp://x' })), /DEADMAN_URL/);
  validateConfig(testConfig({ deadmanUrl: 'https://hc-ping.com/abc' }));
});
