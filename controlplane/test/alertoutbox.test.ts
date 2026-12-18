import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import {
  enqueue,
  outboxTick,
  permanent,
  waitAfter,
  MAX_ATTEMPTS,
  type Notice,
} from '../src/alertoutbox';

// A change of state and the notice for it are written together; delivery can fail or be interrupted and the notice is still there.
describe('the alert outbox', () => {
  let ctx: TestCtx;
  let answer = 200;
  const bodies: string[] = [];
  const hook = (async (_u: string, init: { body: string }) => {
    bodies.push(init.body);
    return { ok: answer < 300, status: answer };
  }) as never;
  const rows = async () =>
    (await ctx.db.query(`SELECT status, attempts, state, last_error FROM alert_outbox ORDER BY id`))
      .rows;
  const event = async () =>
    (
      await ctx.db.query(
        `SELECT state, delivered, delivery_error, detail FROM alert_events ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
  const due = () =>
    ctx.db.query(`UPDATE alert_outbox SET next_attempt_at = now() WHERE status = 'pending'`);
  const sender = () => ({ db: ctx.db, cfg: ctx.cfg, fetch: hook });

  before(async () => {
    ctx = await makeApp({}, hook);
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', interval_seconds: '60' });
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, consecutive, channel_id, org_id) SELECT 'down','consecutive_failures',1,id,$1 FROM alert_channels`,
      [org],
    );
  });
  beforeEach(async () => {
    answer = 200;
    bodies.length = 0;
    await ctx.db.query(`DELETE FROM alert_outbox`);
    await ctx.db.query(`DELETE FROM alert_state`);
    await ctx.db.query(`DELETE FROM alert_events`);
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps a notice the receiver refused, and sends it when the receiver is back', async () => {
    answer = 503;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    let r = await rows();
    assert.equal(r.length, 1);
    assert.equal(r[0].status, 'pending', 'queued for another try, not dropped');
    assert.equal(r[0].attempts, 1);
    assert.equal((await event()).delivered, false);

    answer = 200;
    bodies.length = 0;
    await due();
    assert.equal(await outboxTick(sender(), Date.now()), 1);
    r = await rows();
    assert.equal(r[0].status, 'sent');
    assert.equal(bodies.length, 1, 'sent once');
    const ev = await event();
    assert.equal(ev.delivered, true, 'the event now says it was delivered');
    assert.equal(ev.detail.told[0].delivered, true);
    const s = await ctx.db.query(`SELECT last_notified FROM alert_state`);
    assert.ok(s.rows[0].last_notified, 'reminders can follow now');
  });

  it('retries with the real outbound fetch when the server was built without one (as in production)', async () => {
    answer = 503;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    await due();
    // the worker as scheduler.ts builds it in production: no fetch given
    await outboxTick({ db: ctx.db, cfg: ctx.cfg });
    const r = (await rows())[0];
    assert.equal(r.attempts, 2, 'the retry was made');
    assert.doesNotMatch(
      String(r.last_error),
      /not a function|undefined/,
      'it failed because the receiver is unreachable, not because nothing was wired to send',
    );
  });

  it('is sent by the worker when the process died between the state change and the send', async () => {
    // what is left behind when the claim committed and the process stopped before delivering
    answer = 200;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    const n = (await ctx.db.query(`SELECT * FROM alert_outbox`)).rows[0];
    await ctx.db.query(`DELETE FROM alert_outbox`);
    await ctx.db.query(
      `INSERT INTO alert_outbox (dedup_key, org_id, rule_id, check_id, agent_id, state, since, channel, event, status, attempts)
       VALUES ('lost', $1,$2,$3,$4,'firing',$5,$6,$7,'pending',0)`,
      [n.org_id, n.rule_id, n.check_id, n.agent_id, n.since, n.channel, n.event],
    );
    bodies.length = 0;
    assert.equal(await outboxTick(sender()), 1);
    assert.equal(bodies.length, 1);
    assert.equal((await rows())[0].status, 'sent');
  });

  it('does not send a "firing" that is stale when the alert has resolved meanwhile', async () => {
    answer = 503;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    answer = 200;
    await runCheck(ctx, 'shop', { status: 'passed' }); // recovered; its own notice goes out
    bodies.length = 0;
    await due();
    await outboxTick(sender());
    const r = await rows();
    assert.equal(r[0].status, 'superseded', 'the old firing notice');
    assert.equal(r[0].state, 'firing');
    assert.ok(!bodies.some((b) => /FIRING/.test(b)), 'nothing stale reaches the team');
  });

  it('gives up at once on a refusal that will not change, and after the last try otherwise', async () => {
    answer = 404;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    assert.equal((await rows())[0].status, 'dead');
    assert.match((await event()).delivery_error, /HTTP 404/);

    await ctx.db.query(`DELETE FROM alert_outbox`);
    await ctx.db.query(`DELETE FROM alert_state`);
    answer = 503;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'again' });
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await due();
      await outboxTick(sender());
    }
    const r = await rows();
    assert.equal(r[0].status, 'dead');
    assert.equal(r[0].attempts, MAX_ATTEMPTS);
    assert.match((await event()).delivery_error, /gave up after 7 tries/);
  });

  it('never queues the same change twice', async () => {
    await runCheck(ctx, 'shop', { status: 'failed', error: 'boom' });
    const n = (await ctx.db.query(`SELECT * FROM alert_outbox`)).rows[0];
    const again: Notice = {
      key: n.dedup_key,
      orgId: n.org_id,
      ruleId: n.rule_id,
      checkId: n.check_id,
      agentId: n.agent_id,
      state: 'firing',
      reminder: false,
      since: n.since,
      channel: n.channel,
      event: n.event,
    };
    assert.deepEqual(await enqueue(ctx.db, [again]), []);
    assert.equal((await rows()).length, 1);
  });

  it('waits longer after each failure, and tells permanent refusals from busy ones', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(waitAfter), [30, 120, 300, 900, 1800, 3600, 3600]);
    assert.ok(permanent('HTTP 404'));
    assert.ok(permanent('HTTP 401'));
    assert.ok(!permanent('HTTP 429'));
    assert.ok(!permanent('HTTP 408'));
    assert.ok(!permanent('HTTP 503'));
    assert.ok(!permanent('timed out'));
  });
});
