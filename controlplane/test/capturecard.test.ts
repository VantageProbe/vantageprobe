import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { captureCard } from '../src/pages.network';
import type { RunRow } from '../src/dbtypes';

describe('packets kept from a failed run', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const stored = async (extra: Record<string, string>) => {
    const loc = await addCheckVia(ctx, {
      name: `Capture ${JSON.stringify(extra)}`,
      type: 'tcp',
      target: 'example.com:443',
      ...extra,
    });
    const id = loc.split('/').pop()!.split('?')[0];
    return (await ctx.db.query('SELECT config FROM checks WHERE id = $1', [id])).rows[0].config;
  };
  it('is stored only when asked for', async () => {
    assert.equal((await stored({ cfg_capture_on_failure: 'on' })).capture_on_failure, true);
    assert.equal((await stored({})).capture_on_failure, undefined);
  });
  it('says what the packets showed, with the file, or why there are none', () => {
    const r = { uid: 'abc' } as RunRow;
    const good = String(
      captureCard(r, {
        captured: true,
        file: 'capture.pcap',
        hosts: ['203.0.113.9'],
        summary: { verdict: 'refused the connection', packets: 2, syn_sent: 1, resets_received: 1 },
      }),
    );
    assert.match(good, /refused the connection/);
    assert.match(good, /href="\/artifacts\/abc\/capture\.pcap"/);
    assert.match(String(captureCard(r, { captured: false, reason: 'needs root' })), /needs root/);
    assert.equal(captureCard(r, undefined), '');
  });
});
