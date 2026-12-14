import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertText } from './dom';

describe('ssh, ntp and websocket checks', () => {
  let ctx: TestCtx;
  const base = { interval_seconds: '60', timeout_seconds: '60', enabled: 'on', all_agents: 'on' };
  const post = (payload: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({ ...base, ...payload }),
    });
  const cfgOf = async (slug: string) =>
    (await ctx.db.query(`SELECT config FROM checks WHERE slug = $1`, [slug])).rows[0].config;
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
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'SSHPW', value: 'hunter2-pw' }),
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('creates an ssh check that keeps credentials as secret references and validates the combination', async () => {
    const r = await post({
      name: 'Bastion',
      slug: 'bastion',
      type: 'ssh',
      target: 'bastion.example.com:2222',
      cfg_username: 'ops',
      cfg_password: '{{secret.SSHPW}}',
      cfg_command: 'systemctl is-active nginx',
      cfg_expect_output: 'active',
      cfg_banner_contains: 'OpenSSH',
      cfg_expect_exit: '0',
    });
    assert.equal(r.statusCode, 302);
    const c = await cfgOf('bastion');
    assert.deepEqual(
      [c.username, c.password, c.command, c.expect_output, c.banner_contains, c.expect_exit],
      ['ops', '{{secret.SSHPW}}', 'systemctl is-active nginx', 'active', 'OpenSSH', undefined],
    );
    assert.equal(
      (await post({ name: 'Up', slug: 'up', type: 'ssh', target: 'host.example.com' })).statusCode,
      302,
      'no credentials is a reachability check',
    );
    assert.match(
      (
        await post({
          name: 'B1',
          slug: 'b1',
          type: 'ssh',
          target: 'h.example.com',
          cfg_command: 'id',
        })
      ).body,
      /needs a username/,
    );
    assert.match(
      (
        await post({
          name: 'B2',
          slug: 'b2',
          type: 'ssh',
          target: 'h.example.com',
          cfg_username: 'ops',
        })
      ).body,
      /password or a private key/,
    );
    assert.match(
      (await post({ name: 'B3', slug: 'b3', type: 'ssh', target: 'ssh://h.example.com' })).body,
      /SSH target must be a host name/,
    );
    assert.match(
      (
        await post({
          name: 'B4',
          slug: 'b4',
          type: 'ssh',
          target: 'h.example.com',
          cfg_host_key_sha256: 'md5:aa:bb',
        })
      ).body,
      /Host key must look like SHA256/,
    );
    assert.match(
      (
        await post({
          name: 'B5',
          slug: 'b5',
          type: 'ssh',
          target: 'h.example.com',
          cfg_username: 'o',
          cfg_password: '{{secret.MISSING}}',
        })
      ).body,
      /Unknown secret: MISSING/,
    );
    assert.equal(
      (
        await post({
          name: 'Pinned',
          slug: 'pinned',
          type: 'ssh',
          target: 'h.example.com',
          cfg_host_key_sha256: 'SHA256:' + 'A'.repeat(43),
        })
      ).statusCode,
      302,
    );
  });

  it('creates ntp and websocket checks with defaults and validation', async () => {
    assert.equal(
      (
        await post({
          name: 'Time',
          slug: 'time',
          type: 'ntp',
          target: 'pool.ntp.org',
          cfg_max_offset_ms: '50',
          cfg_max_stratum: '4',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(
      [(await cfgOf('time')).max_offset_ms, (await cfgOf('time')).max_stratum],
      [50, 4],
    );
    assert.equal(
      (await post({ name: 'Time2', slug: 'time2', type: 'ntp', target: 'time.example.com' }))
        .statusCode,
      302,
    );
    assert.deepEqual(
      [(await cfgOf('time2')).max_offset_ms, (await cfgOf('time2')).max_stratum],
      [100, 15],
    );
    assert.equal(
      (
        await post({
          name: 'Live',
          slug: 'live',
          type: 'websocket',
          target: 'wss://app.example.com/socket',
          cfg_send: '{"type":"ping"}',
          cfg_expect: 'pong',
          cfg_subprotocol: 'v1',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(
      [(await cfgOf('live')).send, (await cfgOf('live')).expect, (await cfgOf('live')).subprotocol],
      ['{"type":"ping"}', 'pong', 'v1'],
    );
    assert.match(
      (await post({ name: 'W1', slug: 'w1', type: 'websocket', target: 'https://app.example.com' }))
        .body,
      /ws:\/\/ or wss:\/\//,
    );
    assert.match(
      (await post({ name: 'W2', slug: 'w2', type: 'ntp', target: 'http://x' })).body,
      /NTP target must be a host name/,
    );
  });

  it('shows what each run found, and scrubs a secret that appears in command output', async () => {
    await runCheck(ctx, 'bastion', {
      data: {
        server_version: 'SSH-2.0-OpenSSH_9.6',
        host_key_type: 'ssh-ed25519',
        host_key_sha256: 'SHA256:abc',
        exit_code: 0,
        output: 'active\npassword is hunter2-pw\n',
      },
      duration_ms: 90,
    });
    await runCheck(ctx, 'time', {
      data: { offset_ms: -42.5, delay_ms: 8.2, stratum: 2, reference_id: '10.0.0.1', version: 4 },
      duration_ms: 20,
      status: 'failed',
      error: 'clock offset -42.5 ms is outside ±30 ms',
    });
    await runCheck(ctx, 'live', {
      data: {
        subprotocol: 'v1',
        message: 'pong',
        tls_version: 'TLS 1.3',
        subject: 'app.example.com',
        issuer: 'R3',
        not_after: '2027-01-01T00:00:00Z',
        days_left: 50,
      },
      duration_ms: 70,
    });
    const ssh = await page('bastion');
    for (const re of [
      /SSH-2\.0-OpenSSH_9\.6/,
      /ssh-ed25519 SHA256:abc/,
      /Command output/,
      /active/,
    ])
      assert.match(ssh, re);
    assert.ok(!ssh.includes('hunter2-pw'), 'a secret in command output never reaches the page');
    const ntp = await page('time');
    for (const re of [
      /-42\.5 ms \(the server is behind this agent\)/,
      /8\.2 ms/,
      />Stratum</,
      /10\.0\.0\.1/,
    ])
      assert.match(ntp, re);
    const ws = await page('live');
    for (const re of [/>WebSocket</, /pong/, /app\.example\.com, issued by R3/])
      assert.match(ws, re);
  });

  it('the API accepts the new types', async () => {
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'k', $1, 'admin', 'test')`,
      [(await import('../src/auth')).sha256('cs_k')],
    );
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: { authorization: 'Bearer cs_k' },
      payload: {
        name: 'API ssh',
        type: 'ssh',
        target: 'h.example.com',
        interval_seconds: 300,
        config: { username: 'ops', password: '{{secret.SSHPW}}', command: 'true' },
      },
    });
    assert.equal(r.statusCode, 201);
  });

  it('proxy metrics: a per-check option, shown on the run, with loss, latency and jitter', async () => {
    assert.equal(
      (
        await post({
          name: 'Via proxy',
          slug: 'viaproxy',
          type: 'http',
          target: 'https://shop.example.com',
          cfg_proxy: 'http://proxy.corp:3128',
          cfg_proxy_metrics: 'on',
        })
      ).statusCode,
      302,
    );
    assert.equal((await cfgOf('viaproxy')).proxy_metrics, true);
    assert.equal((await cfgOf('bastion')).proxy_metrics, undefined, 'off unless asked for');
    await runCheck(ctx, 'viaproxy', {
      data: {
        proxy: {
          used: true,
          address: 'proxy.corp:3128',
          sent: 10,
          received: 8,
          loss_pct: 20,
          min_ms: 4.1,
          avg_ms: 9.7,
          max_ms: 31.2,
          jitter_ms: 6.4,
          method: 'tcp',
        },
      },
      duration_ms: 400,
    });
    const p = await page('viaproxy');
    for (const re of [
      />Proxy</,
      /proxy\.corp:3128/,
      /8 of 10 answered/,
      /20%/,
      /4\.1 \/ 9\.7 \/ 31\.2 ms/,
      /Jitter<\/span>6\.4 ms/,
    ])
      assert.match(p, re);
    await runCheck(ctx, 'viaproxy', {
      status: 'failed',
      error: 'proxy unreachable',
      data: {
        proxy: {
          used: true,
          address: 'proxy.corp:3128',
          sent: 10,
          received: 0,
          loss_pct: 100,
          error: 'dial tcp: i/o timeout',
        },
      },
      duration_ms: 9000,
    });
    assert.match(await page('viaproxy'), /0 of 10 answered[\s\S]*dial tcp: i\/o timeout/);
    await runCheck(ctx, 'viaproxy', {
      data: {
        proxy: {
          used: false,
          reason: 'no proxy is in effect for this check, so there is nothing to measure',
        },
      },
      duration_ms: 100,
    });
    assert.match(await page('viaproxy'), /no proxy is in effect/);
  });

  it('shows the hop path to the proxy and per-hop jitter on traceroute runs', async () => {
    await runCheck(ctx, 'viaproxy', {
      data: {
        proxy: {
          used: true,
          address: 'proxy.corp:3128',
          sent: 10,
          received: 10,
          loss_pct: 0,
          avg_ms: 2,
          min_ms: 1,
          max_ms: 3,
          jitter_ms: 0.5,
          hops: [
            {
              hop: 1,
              ip: '10.0.0.1',
              loss_pct: 0,
              avg_ms: 0.8,
              best_ms: 0.5,
              worst_ms: 1.4,
              jitter_ms: 0.3,
            },
            { hop: 2, ip: null, loss_pct: 100 },
            {
              hop: 3,
              ip: '10.9.9.9',
              loss_pct: 0,
              avg_ms: 2.2,
              best_ms: 1.9,
              worst_ms: 3.1,
              jitter_ms: 0.6,
            },
          ],
          path_note: 'traced with ICMP (nothing answered a TCP trace)',
        },
      },
      duration_ms: 90,
    });
    const p = await page('viaproxy');
    for (const re of [
      /Path to the proxy/,
      /10\.9\.9\.9/,
      /no reply/,
      />Jitter</,
      /[Tt]raced with ICMP/,
    ])
      assert.match(p, re);
    await post({ name: 'Path', slug: 'pathcheck', type: 'traceroute', target: 'shop.example.com' });
    await runCheck(ctx, 'pathcheck', {
      data: {
        hops: [
          {
            hop: 1,
            ip: '10.0.0.1',
            loss_pct: 0,
            sent: 10,
            last_ms: 1,
            avg_ms: 1.1,
            best_ms: 0.9,
            worst_ms: 2,
            stdev_ms: 0.3,
            jitter_ms: 0.2,
            jitter_max_ms: 0.9,
          },
          {
            hop: 2,
            ip: '203.0.113.9',
            loss_pct: 0,
            sent: 10,
            last_ms: 20,
            avg_ms: 21,
            best_ms: 19,
            worst_ms: 30,
            stdev_ms: 3,
            jitter_ms: 4.5,
            jitter_max_ms: 11.2,
          },
        ],
        jitter_ms: 4.5,
      },
      duration_ms: 21,
    });
    const stored = (
      await ctx.db.query(`SELECT hop, jitter_ms, jitter_max_ms FROM hops ORDER BY hop`)
    ).rows;
    assert.deepEqual(
      stored.map((r) => [r.hop, r.jitter_ms, r.jitter_max_ms]),
      [
        [1, 0.2, 0.9],
        [2, 4.5, 11.2],
      ],
    );
    const pg = await page('pathcheck');
    assertText(pg, /Jitter[\s\S]*0\.2 ms[\s\S]*4\.5 ms/);
  });
});
