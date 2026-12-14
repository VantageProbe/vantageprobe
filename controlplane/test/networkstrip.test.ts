import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks, select } from './dom';

const hop = (n: number, ip: string | null, loss = 0, avg = 5) => ({
  hop: n,
  ip,
  loss_pct: loss,
  sent: 5,
  last_ms: avg,
  avg_ms: avg,
  best_ms: avg,
  worst_ms: avg,
  stdev_ms: 0,
  jitter_ms: 0.4,
  jitter_max_ms: 1,
});

describe('the network of a run, beside its steps and timings', () => {
  let ctx: TestCtx;
  const ids: Record<string, string> = {};
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });

  before(async () => {
    ctx = await makeApp();
    for (const [slug, type, target] of [
      ['web', 'http', 'https://web.example.com'],
      ['api', 'api', 'https://api.example.com'],
      ['bare', 'http', 'https://bare.example.com'],
    ] as const) {
      const extra: Record<string, string> =
        type === 'api'
          ? { cfg_steps: JSON.stringify([{ name: 'ping', url: 'https://api.example.com/ping' }]) }
          : {};
      ids[slug] = (
        await addCheckVia(ctx, { name: slug, slug, type, target, cfg_network_path: 'on', ...extra })
      )
        .split('/')
        .pop()!;
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('is on the run view of an HTTP check, with its figures and the way to the whole path', async () => {
    await runCheck(ctx, 'web', {
      duration_ms: 300,
      data: {
        status_code: 200,
        path_target: 'web.example.com',
        hops: [hop(1, '192.168.1.1', 0, 1), hop(2, '198.51.100.1', 0, 8), hop(3, '8.8.8.8', 0, 12)],
      },
    });
    const page = (await get(`/checks/${ids.web}`)).body;
    assertLacks(page, '.netstrip'); // the path is on this page, in its own section: a summary of it above would say everything twice
    assertHas(page, '#network [data-runpart="network"] .pr');
    const chips = select(page, '#network .pr-sum span').map((e) => e.text);
    assert.ok(
      chips.some((c) => /3\s*hops/.test(c)),
      chips.join(' | '),
    );
    assert.ok(chips.some((c) => /to the destination/.test(c)));
    assertHas(page, '#network');
  });

  it('is on the run view of an API check too', async () => {
    await runCheck(ctx, 'api', {
      duration_ms: 200,
      data: {
        path_target: 'api.example.com',
        hops: [hop(1, '192.168.1.1', 0, 1), hop(2, '8.8.8.8', 0, 9)],
        api_steps: [
          {
            name: 'ping',
            method: 'GET',
            url: 'https://api.example.com/ping',
            ok: true,
            status_code: 200,
            ms: 5,
          },
        ],
        steps_total: 1,
        steps_passed: 1,
        completion_pct: 100,
        transaction_ms: 5,
      },
    });
    assertHas((await get(`/checks/${ids.api}`)).body, '#network [data-runpart="network"] .pr');
  });

  it('is not there for a run that has no path', async () => {
    await runCheck(ctx, 'bare', { duration_ms: 100, data: { status_code: 200 } });
    assertLacks((await get(`/checks/${ids.bare}`)).body, '.netstrip');
  });

  it('says the destination is reachable when the check passed and only the trace was ignored', async () => {
    await runCheck(ctx, 'web', {
      duration_ms: 310,
      data: {
        status_code: 200,
        path_target: 'web.example.com',
        hops: [hop(1, '192.168.1.1', 0, 1), hop(2, '198.51.100.1', 0, 8), hop(3, null, 100, 0)],
      },
    });
    // the sentence is part of the path drawn in the Network section (it is in the drawing's own data, which the browser draws under the path)
    const section = (await get(`/checks/${ids.web}`)).body.split('id="network"')[1] ?? '';
    const note = section.split('id="runs"')[0];
    assert.match(note, /check itself succeeded, so the destination is reachable/);
  });

  it('is in the run details the browser view fetches for each run it opens', async () => {
    const uid = (
      await ctx.db.query(`SELECT uid FROM runs WHERE check_id = $1 ORDER BY ts DESC LIMIT 1`, [
        ids.web,
      ])
    ).rows[0].uid;
    const frag = (await get(`/checks/${ids.web}/run-details?uid=${uid}`)).body;
    assert.match(frag, /class="card tight netstrip"/);
  });
});
