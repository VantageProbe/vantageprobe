import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, runPage, type TestCtx } from './helpers';
import { assertHas, assertLacks, assertText } from './dom';

describe('result pages of the less common checks', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const get = async (url: string) =>
    (await ctx.app.inject({ method: 'GET', url, headers: ADMIN })).body;

  it('a heartbeat check offers no run to open: its runs are pings with no page of their own', async () => {
    const loc = await addCheckVia(ctx, { name: 'Nightly job', type: 'heartbeat', target: '' });
    const token = (await ctx.db.query(`SELECT ping_token FROM checks WHERE type = 'heartbeat'`))
      .rows[0].ping_token;
    for (const u of ['/start', '', '/fail'])
      await ctx.app.inject({ method: 'GET', url: `/ping/${token}${u}` });
    const page = await get(loc);
    assert.doesNotMatch(page, /href="[^"]*\?run=/, 'no link to a run view that does not exist');
    assert.doesNotMatch(page, /href="\/runs\//, 'no link to a run page that does not exist');
    assert.doesNotMatch(page, /Click a run to see it/, 'no promise of a run view');
    assertLacks(page, '#transaction');
  });

  it('SNMP shows what it has: no empty OID column, no NaN for a missing figure', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Edge router',
      type: 'snmp',
      target: '10.0.0.1',
      cfg_preset: 'interfaces',
    });
    await runCheck(ctx, 'edge-router', {
      steps: { query: 40 },
      data: {
        values: [{ name: 'uptime', value: '12 days', ok: true }],
        interfaces: [{ name: 'eth0', up: true, in_bps: 1200000, out_bps: 800000, util_pct: 4 }],
      },
    });
    const page = await get(loc);
    assert.doesNotMatch(page, /NaN/);
    assert.doesNotMatch(page, /<th class="mut">OID<\/th>/);
    assertHas(page, 'h2', 'Interfaces');
  });

  it('SNMP neighbours: a table of what each port connects to, and a line when there are none', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Core switch',
      type: 'snmp',
      target: '10.0.0.9',
      cfg_preset: 'neighbors',
    });
    await runCheck(ctx, 'core-switch', {
      steps: { query: 30, neighbors: 20 },
      data: {
        values: [],
        neighbors: [
          {
            protocol: 'lldp',
            local_port: 'Gi0/3',
            name: 'core-sw-2',
            port: 'Ethernet1/9',
            chassis: 'aa:bb:cc:00:11:22',
          },
          {
            protocol: 'cdp',
            local_port: 'Gi0/7',
            name: 'edge-9',
            port: 'Gi0/1',
            address: '10.1.2.3',
          },
        ],
      },
    });
    const page = await get(loc);
    assertHas(page, 'h2', 'Neighbours');
    assertText(page, 'core-sw-2');
    assertText(page, '10.1.2.3');
    await runCheck(ctx, 'core-switch', { data: { values: [], neighbors: [] } });
    assertText(await get(loc), 'has learned none over LLDP or CDP');
  });

  it('the measure picker hint only talks about phases when there are several', async () => {
    const loc = await addCheckVia(ctx, { name: 'Path', type: 'traceroute', target: 'example.com' });
    await runCheck(ctx, 'path', { data: { hops: [] }, duration_ms: 20 });
    assert.doesNotMatch(await get(loc), /Every phase is shown to start with/);
  });

  it('an agent-to-agent run lists the path to each agent and why a silent one is silent', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Mesh look',
      type: 'a2a',
      target: '',
      cfg_peers_mode: 'all',
    });
    const peer = (n: number, name: string, over: Record<string, unknown>) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      name,
      host: `10.0.0.${n}`,
      port: 7000,
      status: 'ok',
      sent: 40,
      received: 40,
      loss_pct: 0,
      directional: true,
      loss_fwd_pct: 0,
      loss_ret_pct: 0,
      rtt_min_ms: 1,
      rtt_avg_ms: 2,
      rtt_max_ms: 4,
      jitter_ms: 0.4,
      mos: 4.4,
      ...over,
    });
    const uid = await runCheck(ctx, 'mesh-look', {
      data: {
        peers: [
          peer(2, 'paris-1', {}),
          peer(3, 'sao-1', {
            status: 'unreachable',
            class: 'filtered',
            received: 0,
            loss_pct: 100,
          }),
        ],
      },
    });
    const page = await runPage(ctx.app, uid);
    for (const re of [
      /paris-1/,
      /sao-1/,
      /answering/,
      /no answer/,
      /firewall is dropping it/,
      /Paths to other agents/,
    ])
      assert.match(page.body, re);
    assert.doesNotMatch(
      page.body.slice(page.body.indexOf('sao-1')),
      /out \d+% · back/,
      'no direction for a path that never answered',
    );
    assert.match(
      await get(loc),
      /Paths to other agents/,
      'and the check page shows the same for the run it opens on',
    );
  });

  it('never stores or shows a token an API response carried, even from an agent that does not hide it', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Oauth login',
      type: 'api',
      target: 'https://auth.test',
      cfg_steps: JSON.stringify([
        { name: 'login', method: 'POST', url: 'https://auth.test/token', assert: ['status = 200'] },
      ]),
    });
    const token = 'ya29.a0AfH6SMB-this-must-not-be-shown';
    const uid = await runCheck(ctx, 'oauth-login', {
      duration_ms: 50,
      data: {
        api_steps: [
          {
            name: 'login',
            method: 'POST',
            url: 'https://auth.test/token?client_secret=shh-secret-1',
            ok: true,
            status_code: 200,
            ms: 50,
            request: { body: 'grant_type=client_credentials&client_secret=shh-secret-1' },
            response: {
              content_type: 'application/json',
              body: JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 3600 }),
            },
          },
        ],
        steps_total: 1,
        steps_passed: 1,
        completion_pct: 100,
      },
    });
    const stored = JSON.stringify(
      (await ctx.db.query(`SELECT extra FROM runs WHERE uid = $1`, [uid])).rows[0],
    );
    assert.ok(!stored.includes(token) && !stored.includes('shh-secret-1'), 'not in the database');
    for (const body of [(await runPage(ctx.app, uid)).body, await get(loc)]) {
      assert.ok(!body.includes(token) && !body.includes('shh-secret-1'), 'not on the page');
    }
    assert.match(
      (await runPage(ctx.app, uid)).body,
      /expires_in|Bearer/,
      'the harmless part of the response is still shown',
    );
    // the steps end to end on one timeline, each in the colour of its card
    const run = (await runPage(ctx.app, uid)).body;
    assert.match(run, /class="apitl"/);
    assert.match(run, /data-apigo="1"/);
    assert.match(run, /id="apistep-1" style="--c:var\(--s1\)"/, 'the card has its own colour');
  });

  it('draws the picked run’s own path, and the recent runs merged only for the latest', async () => {
    const loc = await addCheckVia(ctx, {
      name: 'Path look',
      type: 'traceroute',
      target: 'example.com',
    });
    const trace = (ip: string) => ({
      data: {
        resolved_ip: '93.184.216.34',
        destination_reached: true,
        hops: [
          { ttl: 1, ip: '10.0.0.1', rtt_ms: 1 },
          { ttl: 2, ip, rtt_ms: 5 },
          { ttl: 3, ip: '93.184.216.34', rtt_ms: 9 },
        ],
      },
    });
    const first = await runCheck(ctx, 'path-look', trace('62.1.1.1'));
    await runCheck(ctx, 'path-look', trace('62.9.9.9'));
    const graphOf = (html: string) => {
      const part = html.split('data-runpart="network"')[1] ?? '';
      const m = /class="pr" data-spec="([^"]*)"/.exec(part);
      return {
        spec: JSON.parse((m?.[1] ?? '{}').replace(/&quot;/g, '"').replace(/&amp;/g, '&')),
        note: part.includes('The path of this run alone'),
      };
    };
    const latest = graphOf(await get(loc));
    assert.ok(latest.spec.graph, 'the latest run’s graph merges the recent routes');
    assert.equal(latest.note, false);
    const picked = graphOf(await get(`${loc}?run=${first}`));
    assert.equal(picked.spec.graph, undefined, 'a run picked on purpose is drawn alone');
    assert.equal(picked.note, true, 'and says so');
  });
});
