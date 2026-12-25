import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_AUTH, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { correctStart } from '../src/resultrows';

const T = (s: string) => new Date(`2026-06-01T12:${s}Z`);

describe('placing a run on the control plane clock', () => {
  it('applies the offset the agent measured', () => {
    const c = correctStart(T('00:00'), {
      offsetMs: 90_000,
      leasedAt: T('01:00'),
      durationMs: 1000,
      now: T('02:00'),
    });
    assert.equal(c.at.toISOString(), T('01:30').toISOString());
    assert.deepEqual([c.offsetMs, c.movedMs], [90_000, 90_000]);
  });
  it('keeps a run without an offset between its lease and its report', () => {
    // an older agent whose clock is ten minutes slow
    const slow = correctStart(T('00:00'), {
      leasedAt: T('10:00'),
      durationMs: 2000,
      now: T('10:05'),
    });
    assert.equal(slow.at.toISOString(), T('10:00').toISOString());
    assert.equal(slow.offsetMs, null);
    // and one whose clock is fast: the run ended before it was reported
    const fast = correctStart(T('20:00'), {
      leasedAt: T('10:00'),
      durationMs: 2000,
      now: T('10:05'),
    });
    assert.equal(fast.at.toISOString(), T('10:03').toISOString());
  });
  it('changes nothing for an agent whose clock is right', () => {
    const c = correctStart(T('10:01'), {
      offsetMs: 3,
      leasedAt: T('10:00'),
      durationMs: 500,
      now: T('10:05'),
    });
    assert.equal(c.at.getTime(), T('10:01').getTime() + 3);
    assert.equal(c.movedMs, 3);
  });
  it('ignores an offset that is not a number or is absurd, and copes without a lease', () => {
    for (const offsetMs of ['x', null, Number.NaN, 400 * 86_400_000])
      assert.equal(
        correctStart(T('10:01'), { offsetMs, now: T('10:05') }).offsetMs,
        null,
        String(offsetMs),
      );
    assert.equal(
      correctStart(T('30:00'), { now: T('10:05') }).at.toISOString(),
      T('10:05').toISOString(),
      'never in the future',
    );
  });
});

describe('clock offsets through the agent API', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Web',
      slug: 'web',
      type: 'http',
      target: 'https://example.com',
    });
  });
  after(() => ctx.close());

  it('sends its own time to agents to the millisecond', async () => {
    const before = Date.now();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: AGENT_AUTH,
      payload: {},
    });
    const t = Number(r.headers['x-vantageprobe-time']);
    assert.ok(
      t >= before && t <= Date.now(),
      `x-vantageprobe-time ${r.headers['x-vantageprobe-time']}`,
    );
  });

  it('stores the run at the corrected time and keeps the offset with it', async () => {
    const offset = 7 * 60_000; // the agent's clock is seven minutes slow
    const uid = await runCheck(ctx, 'web', {
      started_at: new Date(Date.now() - offset).toISOString(),
      clock_offset_ms: offset,
    });
    const { rows } = await ctx.db.query(
      `SELECT ts, extra->'clock' AS clock FROM runs WHERE uid = $1`,
      [uid],
    );
    assert.ok(Math.abs(new Date(rows[0].ts).getTime() - Date.now()) < 10_000, `ts ${rows[0].ts}`);
    assert.equal(rows[0].clock.offset_ms, offset);
    assert.ok(rows[0].clock.moved_ms >= offset - 1000);
  });
});
