import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { failureReason } from '../src/failurereason';

describe('udp checks', () => {
  let ctx: TestCtx;
  const base = { interval_seconds: '60', timeout_seconds: '10', enabled: 'on', all_agents: 'on' };
  const post = (payload: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({ ...base, type: 'udp', ...payload }),
    });
  const cfgOf = async (slug: string) =>
    (await ctx.db.query('SELECT config FROM checks WHERE slug = $1', [slug])).rows[0]?.config;
  const page = async (slug: string) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${(await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [slug])).rows[0].id}`,
        headers: ADMIN,
      })
    ).body;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps the message, what the answer must be and the longest wait', async () => {
    const r = await post({
      name: 'Radius',
      slug: 'radius',
      target: 'radius.example.com:1812',
      cfg_payload: '01 00 00 14',
      cfg_payload_hex: 'true',
      cfg_match: 'regex',
      cfg_expect: '^\\x02',
      cfg_max_rtt_ms: '250',
    });
    assert.equal(r.statusCode, 302);
    assert.deepEqual(await cfgOf('radius'), {
      payload: '01 00 00 14',
      payload_hex: true,
      match: 'regex',
      expect: '^\\x02',
      max_rtt_ms: 250,
    });
    assert.equal(
      (await post({ name: 'Any', slug: 'any', target: '[2001:db8::1]:9000', cfg_payload: 'ping' }))
        .statusCode,
      302,
    );
    assert.deepEqual(await cfgOf('any'), { payload: 'ping' }, 'no expectation: any answer passes');
  });

  it('refuses what cannot work, saying why', async () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ target: 'game.example.com', cfg_payload: 'x' }, /UDP target must be host:port/],
      [{ target: 'game.example.com:27015' }, /needs a message to send/],
      [
        { target: 'game.example.com:27015', cfg_payload: 'zz', cfg_payload_hex: 'true' },
        /not valid hex/,
      ],
      [
        { target: 'game.example.com:27015', cfg_payload: 'x', cfg_match: 'regex', cfg_expect: '(' },
        /not a valid regular expression/,
      ],
      [
        {
          target: 'game.example.com:27015',
          cfg_payload: 'x',
          cfg_expect: 'q',
          cfg_expect_hex: 'true',
        },
        /expected answer is not valid hex/,
      ],
    ];
    for (const [i, [p, re]] of cases.entries()) {
      const r = await post({ name: `Bad ${i}`, slug: `bad-${i}`, ...p });
      assert.notEqual(r.statusCode, 302, `case ${i} must not save`);
      assert.match(r.body, re);
      assert.equal(await cfgOf(`bad-${i}`), undefined);
    }
  });

  it('shows the round trip, the bytes and what came back, and names a closed port', async () => {
    await post({ name: 'Echo', slug: 'echo', target: 'echo.example.com:7', cfg_payload: 'ping' });
    await runCheck(ctx, 'echo', {
      data: {
        rtt_ms: 3.21,
        bytes_sent: 4,
        bytes_received: 9,
        reply: 'pong <ok>',
        reply_format: 'text',
        remote_addr: '192.0.2.7:7',
      },
      steps: { dns: 2, rtt: 3 },
      duration_ms: 6,
    });
    const body = await page('echo');
    for (const re of [
      /3\.2 ms/,
      />Bytes received</,
      /pong &lt;ok&gt;/,
      /Answered by/,
      /192\.0\.2\.7:7/,
    ])
      assert.match(body, re);
    await runCheck(ctx, 'echo', {
      status: 'failed',
      error: 'no UDP answer from 192.0.2.7:7: i/o timeout',
      data: { bytes_sent: 4, failed_phase: 'reply', remote_addr: '192.0.2.7:7' },
      duration_ms: 10000,
    });
    const silent = await page('echo');
    assert.match(
      silent,
      /Sent to <span class="mono">192\.0\.2\.7:7/,
      'nothing answered, so it says where it was sent',
    );
    assert.doesNotMatch(silent, /Answered by/);
    assert.equal(
      failureReason(
        'nothing answers UDP on 192.0.2.7:7: its host says the port is closed',
        'connect',
      ),
      'Port closed',
    );
    assert.equal(
      failureReason('no UDP answer from 192.0.2.7:7: i/o timeout', 'reply'),
      'Timed out (reply)',
    );
  });
});
