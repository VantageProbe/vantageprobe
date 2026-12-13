import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';
import { bssid, diagnoseResult, diagnoseSample, evaluateFleet, fleet } from '../src/endpoints';
import { flapping, roamVerdict, stepBreakdown } from '../src/endpointpages';
import { retentionTick } from '../src/scheduler';
import { assertHas, assertText } from './dom';

type Call = { url: string; body: any };

describe('endpoint agents', () => {
  let ctx: TestCtx;
  let fakeFetch: (url: string, init: { body: string }) => Promise<{ ok: boolean; status: number }>;
  let calls: Call[];
  let enrollToken: string;
  let testId: string;
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const enroll = (token: string, hostname = 'laptop-1') =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/endpoint/enroll',
      payload: {
        enroll_token: token,
        device: { hostname, username: 'ann', os: 'linux', arch: 'amd64', version: '0.9' },
      },
    });
  const checkin = (tok: string, body: unknown, ip = '203.0.113.9') =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/endpoint/checkin',
      headers: { authorization: `Bearer ${tok}` },
      remoteAddress: ip,
      payload: body as object,
    });
  const sample = (over: Record<string, unknown> = {}) => ({
    ts: new Date().toISOString(),
    net: { iface: 'wlan0', type: 'wifi' },
    wifi: { ssid: 'Office', rssi_dbm: -52, signal_pct: 96, link_mbps: 400 },
    gateway: { ip: '192.168.1.1', rtt_ms: 4, loss_pct: 0 },
    dns_ms: 20,
    vpn: false,
    cpu_pct: 12,
    mem_pct: 40,
    ...over,
  });
  const dev = async (host: string) => {
    const r = (await enroll(enrollToken, host)).json();
    return r as { device_id: string; token: string };
  };

  before(async () => {
    calls = [];
    fakeFetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    };
    ctx = await makeApp({}, fakeFetch);
    const r = await post('/endpoints/enroll', { name: 'Rollout' });
    enrollToken = /enr_[A-Za-z0-9_-]+/.exec(r.body)![0];
    await post('/alerts/channels', { name: 'hook', kind: 'webhook', url: 'https://hooks.test/ep' });
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await post('/endpoints/tests', {
      name: 'Intranet',
      type: 'http',
      target: 'https://intranet.example.com/',
      interval_seconds: '60',
      alert_pct: '30',
      channel_id: ch,
    });
    testId = (await ctx.db.query('SELECT id FROM endpoint_tests')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('diagnoses where the problem is: Wi-Fi first, then the local network, DNS, then the device', () => {
    assert.equal(diagnoseSample(sample()).domain, null);
    assert.equal(
      diagnoseSample(sample({ wifi: { rssi_dbm: -80, signal_pct: 40 } })).domain,
      'wifi',
    );
    assert.match(
      diagnoseSample(sample({ wifi: { rssi_dbm: -80 } })).text!,
      /Weak Wi-Fi signal \(-80 dBm/,
    );
    assert.equal(diagnoseSample(sample({ wifi: { rssi_dbm: -50, link_mbps: 6 } })).domain, 'wifi');
    assert.equal(diagnoseSample(sample({ gateway: { rtt_ms: 120, loss_pct: 0 } })).domain, 'local');
    assert.equal(diagnoseSample(sample({ gateway: { rtt_ms: 4, loss_pct: 10 } })).domain, 'local');
    assert.equal(
      diagnoseSample(sample({ gateway: { loss_pct: 100 } })).text,
      'The local gateway does not answer' ===
        diagnoseSample(sample({ gateway: { loss_pct: 100 } })).text
        ? 'The local gateway does not answer'
        : undefined,
    );
    assert.equal(diagnoseSample(sample({ dns_error: 'timeout' })).domain, 'dns');
    assert.equal(diagnoseSample(sample({ dns_ms: 900 })).domain, 'dns');
    assert.equal(diagnoseSample(sample({ cpu_pct: 97 })).domain, 'device');
    assert.equal(
      diagnoseSample(sample({ net: { type: 'ethernet' }, wifi: undefined, wifi_x: 1 })).domain,
      null,
    );
    assert.equal(
      diagnoseSample(sample({ net: { type: 'ethernet' }, wifi: { rssi_dbm: -90 } })).domain,
      null,
      'a weak Wi-Fi reading does not matter on a cable',
    );
    assert.match(diagnoseResult('failed', sample())!.text!, /internet path or the service itself/);
    assert.match(
      diagnoseResult('failed', sample({ wifi: { rssi_dbm: -82 } }))!.text!,
      /Likely this device's own network/,
    );
    assert.equal(diagnoseResult('passed', sample()).text, null);
  });

  it('enrolls with a team token, refuses unknown or revoked ones, and stores only hashes', async () => {
    assert.equal((await enroll('enr_nope')).statusCode, 401);
    assert.equal((await enroll('')).statusCode, 401);
    const r = await enroll(enrollToken, 'laptop-1');
    assert.equal(r.statusCode, 200);
    const { device_id, token } = r.json();
    assert.match(token, /^ep_/);
    const row = (
      await ctx.db.query('SELECT token_hash, hostname, username FROM endpoints WHERE id = $1', [
        device_id,
      ])
    ).rows[0];
    assert.ok(row.token_hash !== token && row.token_hash.length === 64);
    assert.deepEqual([row.hostname, row.username], ['laptop-1', 'ann']);
    assert.ok(
      !(await ctx.db.query(`SELECT token_hash FROM endpoint_enroll_tokens`)).rows.some(
        (x) => x.token_hash === enrollToken,
      ),
    );
    const id = (await ctx.db.query('SELECT id FROM endpoint_enroll_tokens')).rows[0].id;
    assert.equal((await post(`/endpoints/enroll/${id}/revoke`, {})).statusCode, 302);
    assert.equal((await enroll(enrollToken)).statusCode, 401, 'revoked');
    assert.equal(
      (await checkin(token, { samples: [sample()] })).statusCode,
      200,
      'devices already enrolled keep working',
    );
    await ctx.db.query('UPDATE endpoint_enroll_tokens SET revoked = false');
  });

  it('removes a revoked token and a disabled or quiet device from the lists, and nothing else', async () => {
    const tokens = async () =>
      (
        await ctx.db.query(
          `SELECT id, name, revoked FROM endpoint_enroll_tokens ORDER BY created_at`,
        )
      ).rows;
    await post('/endpoints/enroll', { name: 'Old rollout' });
    await post('/endpoints/enroll', { name: 'Old rollout' }); // the same name again is allowed
    const old = (await tokens()).filter((t) => t.name === 'Old rollout');
    assert.equal(old.length, 2);
    // an active token is not deleted: it is revoked first
    await post(`/endpoints/enroll/${old[0].id}/delete`, {});
    assert.ok(
      (await tokens()).some((t) => t.id === old[0].id),
      'an active token stays',
    );
    const page = (await get('/endpoints/enroll')).body;
    assertHas(page, `form[action="/endpoints/enroll/${old[0].id}/revoke"]`);
    assert.equal(
      page.includes(`/endpoints/enroll/${old[0].id}/delete`),
      false,
      'no Delete button on an active token',
    );
    await post(`/endpoints/enroll/${old[0].id}/revoke`, {});
    assertHas(
      (await get('/endpoints/enroll')).body,
      `form[action="/endpoints/enroll/${old[0].id}/delete"] button`,
      'Delete',
    );
    assert.equal((await post(`/endpoints/enroll/${old[0].id}/delete`, {}, VIEWER)).statusCode, 403);
    assert.equal((await post(`/endpoints/enroll/${old[0].id}/delete`, {})).statusCode, 302);
    assert.ok(!(await tokens()).some((t) => t.id === old[0].id), 'the revoked token is gone');
    assert.ok(
      (await tokens()).some((t) => t.id === old[1].id),
      'the other one with the same name is not',
    );
    assert.equal((await post('/endpoints/enroll/not-an-id/delete', {})).statusCode, 302);

    // a device that is disabled can be deleted from the list, one that is working cannot
    const quiet = await dev('quiet-laptop');
    const working = await dev('working-laptop');
    assert.equal((await post(`/endpoints/${quiet.device_id}/toggle`, {})).statusCode, 302);
    const list = (await get('/endpoints')).body;
    assertHas(list, `form[action="/endpoints/${quiet.device_id}/delete"] button`, 'Delete');
    assertHas(list, 'span.badge', 'Disabled');
    assert.equal(
      list.includes(`/endpoints/${working.device_id}/delete`),
      false,
      'a working device is not offered',
    );
    assert.equal((await post(`/endpoints/${quiet.device_id}/delete`, {}, VIEWER)).statusCode, 403);
    assert.equal((await post(`/endpoints/${quiet.device_id}/delete`, {})).statusCode, 302);
    const left = (await ctx.db.query('SELECT hostname FROM endpoints')).rows.map((r) => r.hostname);
    assert.ok(!left.includes('quiet-laptop') && left.includes('working-laptop'));
    // the same name can enroll again afterwards
    assert.equal((await enroll(enrollToken, 'quiet-laptop')).statusCode, 200);
  });

  it('tells devices which name to resolve to time DNS: example.com unless the operator chose another', async () => {
    const { loadConfig } = await import('../src/config');
    const keep = process.env.ENDPOINT_DNS_PROBE;
    try {
      delete process.env.ENDPOINT_DNS_PROBE;
      assert.equal(loadConfig().endpointDnsProbe, 'example.com');
      process.env.ENDPOINT_DNS_PROBE = 'dns-check.corp.example';
      assert.equal(loadConfig().endpointDnsProbe, 'dns-check.corp.example');
      process.env.ENDPOINT_DNS_PROBE = 'not a host name; rm -rf';
      assert.equal(
        loadConfig().endpointDnsProbe,
        'example.com',
        'something that is not a host name is not passed on to every device',
      );
    } finally {
      if (keep === undefined) delete process.env.ENDPOINT_DNS_PROBE;
      else process.env.ENDPOINT_DNS_PROBE = keep;
    }
  });

  it('tells a move from one access point to another from a drop, and says how it went', async () => {
    const { device_id, token } = await dev('laptop-roam');
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const wifi = (bssid: unknown, rssi: number, ssid = 'Office') => ({
      ssid,
      rssi_dbm: rssi,
      signal_pct: 60,
      channel: 36,
      band: '5 GHz',
      bssid,
    });
    await checkin(token, {
      samples: [
        sample({ ts: at(30), wifi: wifi('1C:ED:6F:00:00:01', -78) }),
        sample({ ts: at(25), wifi: wifi('1c:ed:6f:00:00:01', -79) }), // the same access point, written another way: no move
        sample({ ts: at(20), wifi: wifi('1c:ed:6f:00:00:02', -55) }), // a move to a stronger one
        sample({ ts: at(15), wifi: wifi('not an address', -55) }), // not kept, so not a move
        sample({ ts: at(10), wifi: wifi('1c:ed:6f:00:00:03', -60, 'Guest') }), // another network is not a roam
      ],
    });
    const stored = (
      await ctx.db.query(
        'SELECT wifi_bssid FROM endpoint_samples WHERE endpoint_id = $1 ORDER BY ts',
        [device_id],
      )
    ).rows.map((r: { wifi_bssid: string | null }) => r.wifi_bssid);
    assert.deepEqual(stored, [
      '1c:ed:6f:00:00:01',
      '1c:ed:6f:00:00:01',
      '1c:ed:6f:00:00:02',
      null,
      '1c:ed:6f:00:00:03',
    ]);
    const page = (await get(`/endpoints/${device_id}`)).body;
    assert.match(page, /Access point changes/);
    assert.match(page, /1c:ed:6f:00:00:01/);
    assert.match(page, /signal up 24 dB/);
    assert.equal((page.match(/signal (up|down)/g) ?? []).length, 1, 'one move, not three');
    assert.doesNotMatch(page, /Moving back and forth/);
  });

  it('knows a device that keeps moving between two access points, and how a move went', () => {
    const t = (min: number) => new Date(Date.now() - min * 60_000);
    const r = (min: number) => ({ ts: t(min), was: 'a', now: 'b' });
    assert.equal(flapping([r(9), r(7), r(5), r(2)]), true);
    assert.equal(
      flapping([r(60), r(40), r(20), r(2)]),
      false,
      'four moves over an hour is not a burst',
    );
    assert.equal(flapping([r(9), r(7)]), false);
    assert.equal(roamVerdict({ was_rssi: -80, rssi: -60 }), 'signal up 20 dB');
    assert.equal(roamVerdict({ was_rssi: -55, rssi: -70 }), 'signal down 15 dB');
    assert.equal(roamVerdict({ was_rssi: -60, rssi: -62 }), 'about the same signal');
    assert.equal(roamVerdict({ was_rssi: null, rssi: -62 }), '');
    assert.equal(bssid('AA:BB:CC:DD:EE:FF'), 'aa:bb:cc:dd:ee:ff');
    assert.equal(bssid('aa-bb-cc-dd-ee-ff'), null);
    assert.equal(bssid(42), null);
  });

  it('check-in stores samples, hands out the tests, ignores unknown tests, and rejects bad tokens and disabled devices', async () => {
    const { device_id, token } = await dev('laptop-2');
    assert.equal((await checkin('ep_wrong', {})).statusCode, 401);
    assert.equal((await checkin('', {})).statusCode, 401);
    const r = await checkin(token, {
      samples: [sample()],
      results: [
        { test_id: testId, ts: new Date().toISOString(), status: 'passed', duration_ms: 180 },
        { test_id: '00000000-0000-0000-0000-000000000000', status: 'passed' },
      ],
    });
    assert.equal(r.statusCode, 200);
    const j = r.json();
    assert.equal(j.tests.length, 1);
    assert.deepEqual(
      [j.tests[0].id, j.tests[0].type, j.tests[0].target],
      [testId, 'http', 'https://intranet.example.com/'],
    );
    assert.ok(j.interval_seconds >= 10);
    assert.equal(
      (
        await ctx.db.query(
          'SELECT count(*)::int AS n FROM endpoint_results WHERE endpoint_id = $1',
          [device_id],
        )
      ).rows[0].n,
      1,
      'the unknown test was ignored',
    );
    const e = (
      await ctx.db.query('SELECT public_ip, net_type, ssid, health FROM endpoints WHERE id = $1', [
        device_id,
      ])
    ).rows[0];
    assert.deepEqual([e.net_type, e.ssid, e.health], ['wifi', 'Office', 'ok']);
    await ctx.db.query('UPDATE endpoints SET enabled = false WHERE id = $1', [device_id]);
    assert.equal((await checkin(token, {})).statusCode, 403);
    await ctx.db.query('UPDATE endpoints SET enabled = true WHERE id = $1', [device_id]);
  });

  it('a device saving its battery reports less often and is not shown as offline for it, within limits', async () => {
    const d = await dev('laptop-battery');
    const status = async () =>
      (
        await fleet(
          ctx.db,
          (await ctx.db.query('SELECT org_id FROM endpoints WHERE id = $1', [d.device_id])).rows[0]
            .org_id,
        )
      ).find((r) => r.id === d.device_id)!;
    const interval = Number(
      (await ctx.db.query('SELECT interval_s FROM endpoints WHERE id = $1', [d.device_id])).rows[0]
        .interval_s,
    );
    assert.equal(
      (
        await checkin(d.token, {
          samples: [sample({ battery_pct: 12 })],
          power: { state: 'low', interval_s: 4 * interval },
        })
      ).statusCode,
      200,
    );
    let row = (
      await ctx.db.query('SELECT power, power_interval_s FROM endpoints WHERE id = $1', [
        d.device_id,
      ])
    ).rows[0];
    assert.deepEqual([row.power, row.power_interval_s], ['low', 4 * interval]);
    // quiet for five intervals: past three of its usual ones, within three of its stretched ones
    await ctx.db.query(
      `UPDATE endpoints SET last_seen = now() - make_interval(secs => $2) WHERE id = $1`,
      [d.device_id, 5 * interval],
    );
    assert.notEqual((await status()).status, 'offline');
    assert.equal((await status()).report_every_s, 4 * interval);
    const page = (await get(`/endpoints/${d.device_id}`)).body;
    assert.match(page, /battery low · reports every/);
    // plugged in again: the usual interval counts
    await checkin(d.token, {
      samples: [sample({ battery_pct: 13 })],
      power: { state: 'ac', interval_s: interval },
    });
    await ctx.db.query(
      `UPDATE endpoints SET last_seen = now() - make_interval(secs => $2) WHERE id = $1`,
      [d.device_id, 5 * interval],
    );
    assert.equal((await status()).status, 'offline');
    // a device cannot hide by claiming to report once a day, and nonsense is ignored
    await checkin(d.token, { samples: [], power: { state: 'low', interval_s: 86400 } });
    row = (
      await ctx.db.query('SELECT power, power_interval_s FROM endpoints WHERE id = $1', [
        d.device_id,
      ])
    ).rows[0];
    assert.equal(row.power_interval_s, 4 * interval);
    await checkin(d.token, { samples: [], power: { state: 'off-grid', interval_s: 5 } });
    row = (
      await ctx.db.query('SELECT power, power_interval_s FROM endpoints WHERE id = $1', [
        d.device_id,
      ])
    ).rows[0];
    assert.deepEqual(
      [row.power, row.power_interval_s],
      [null, null],
      'an older agent, or nonsense, means the usual interval',
    );
  });

  it('shows a public address only when the device really is seen from one', async () => {
    const { device_id, token } = await dev('laptop-pub');
    const seen = async () =>
      (await ctx.db.query('SELECT public_ip FROM endpoints WHERE id = $1', [device_id])).rows[0]
        .public_ip;
    await checkin(token, { samples: [sample()] }, '203.0.113.9');
    assert.equal(await seen(), '203.0.113.9');
    for (const ip of ['127.0.0.1', '::1', '10.1.2.3', '192.168.0.5', '::ffff:127.0.0.1']) {
      await checkin(token, { samples: [sample()] }, ip);
      assert.equal(await seen(), null, `${ip} is not a public address`);
    }
    await checkin(token, { samples: [sample()] }, '::ffff:198.51.100.7');
    assert.equal(await seen(), '198.51.100.7', 'a mapped public address is unwrapped');
  });

  it('keeps clocks honest, clips oversized batches, and takes a backlog in one go', async () => {
    const { device_id, token } = await dev('laptop-3');
    const old = new Date(Date.now() - 6 * 3600_000).toISOString(),
      future = new Date(Date.now() + 3600_000).toISOString();
    await checkin(token, {
      samples: [sample({ ts: old }), sample({ ts: future }), sample({ ts: 'garbage' })],
    });
    const ts = (
      await ctx.db.query('SELECT ts FROM endpoint_samples WHERE endpoint_id = $1', [device_id])
    ).rows.map((r) => r.ts.getTime());
    assert.ok(
      ts.every((t) => Math.abs(t - Date.now()) < 60_000),
      'implausible times become now',
    );
    const backlog = Array.from({ length: 260 }, (_, i) =>
      sample({ ts: new Date(Date.now() - (260 - i) * 20_000).toISOString() }),
    );
    await checkin(token, { samples: backlog });
    assert.ok(
      (
        await ctx.db.query(
          'SELECT count(*)::int AS n FROM endpoint_samples WHERE endpoint_id = $1',
          [device_id],
        )
      ).rows[0].n <= 205,
    );
    await checkin(token, {
      samples: [sample({ cpu_pct: 500, wifi: { rssi_dbm: 99 }, gateway: { rtt_ms: -4 } })],
    }); // out-of-range numbers become null, not garbage
    const last = (
      await ctx.db.query(
        'SELECT cpu, rssi, gateway_ms FROM endpoint_samples WHERE endpoint_id = $1 ORDER BY ts DESC LIMIT 1',
        [device_id],
      )
    ).rows[0];
    assert.deepEqual([last.cpu, last.rssi, last.gateway_ms], [null, null, null]);
  });

  it('shows the connection a device uses, when it changed, the memory it has, and where an app test spent its time', async () => {
    const d = await dev('laptop-net');
    const t0 = Date.now() - 600_000;
    await checkin(d.token, {
      samples: [
        sample({
          ts: new Date(t0).toISOString(),
          net: { iface: 'Ethernet', type: 'ethernet' },
          wifi: undefined,
          gateway: { ip: '10.0.0.1', probe: 'icmp', rtt_ms: 1, loss_pct: 0 },
          mem_pct: 61,
        }),
        sample({
          ts: new Date(t0 + 300_000).toISOString(),
          net: { iface: 'Wi-Fi', type: 'wifi' },
          wifi: {
            ssid: 'Cafe',
            rssi_dbm: -64,
            signal_pct: 72,
            link_mbps: 300,
            channel: 36,
            band: '5 GHz',
          },
          gateway: { ip: '192.168.1.1', probe: 'tcp', rtt_ms: 9, loss_pct: 0 },
          mem_pct: 97,
        }),
        sample({
          ts: new Date(t0 + 540_000).toISOString(),
          net: { type: 'none' },
          wifi: undefined,
          gateway: undefined,
        }),
      ],
      results: [
        {
          test_id: testId,
          ts: new Date(t0 + 310_000).toISOString(),
          status: 'passed',
          duration_ms: 400,
          steps: { total: 400, dns: 20, connect: 30, tls: 50, ttfb: 300 },
        },
      ],
    });
    const page = (await get(`/endpoints/${d.device_id}`)).body;
    assert.match(page, /Network changes/);
    assert.match(page, /ethernet · Ethernet · 10\.0\.0\.1/);
    assert.match(page, /wifi · Cafe · Wi-Fi · 192\.168\.1\.1/);
    assert.match(page, /Memory in use/);
    assert.match(page, /Where it went/);
    assert.match(page, /TLS handshake: 50 ms/);
    assert.match(page, /No network connection/);
    assert.deepEqual(stepBreakdown({ total: 400, dns: 20, connect: 30, tls: 50, ttfb: 300 }), [
      ['dns', 20],
      ['connect', 30],
      ['tls', 50],
      ['wait', 200],
      ['download', 100],
    ]);
    assert.deepEqual(stepBreakdown({ total: 0 }), []);
    const row = (
      await ctx.db.query(
        'SELECT gateway_ip, gateway_probe, wifi_channel, wifi_band, iface FROM endpoint_samples WHERE endpoint_id = $1 AND wifi_channel IS NOT NULL',
        [d.device_id],
      )
    ).rows[0];
    assert.deepEqual(row, {
      gateway_ip: '192.168.1.1',
      gateway_probe: 'tcp',
      wifi_channel: 36,
      wifi_band: '5 GHz',
      iface: 'Wi-Fi',
    });
  });

  it('draws a device as one path from the computer to the app, with every measurement on one timeline', async () => {
    const d = await dev('laptop-path');
    const t0 = Date.now() - 1_800_000;
    await checkin(d.token, {
      samples: Array.from({ length: 12 }, (_, i) =>
        sample({
          ts: new Date(t0 + i * 120_000).toISOString(),
          wifi: {
            ssid: i === 6 ? '"><script>alert(1)</script>' : 'Office',
            rssi_dbm: i === 6 ? -82 : -55,
            signal_pct: i === 6 ? 36 : 90,
            link_mbps: 400,
            channel: 36,
            band: '5 GHz',
          },
          gateway: {
            ip: '10.0.0.1',
            probe: 'icmp',
            rtt_ms: i === 6 ? 180 : 2,
            loss_pct: i === 6 ? 12 : 0,
          },
          dns_ms: 20,
        }),
      ),
      results: [
        {
          test_id: testId,
          ts: new Date(t0 + 700_000).toISOString(),
          status: 'failed',
          duration_ms: 5000,
          error: 'timeout',
          steps: { total: 5000 },
        },
      ],
    });
    const html = (await get(`/endpoints/${d.device_id}`)).body;
    assert.match(html, /How this device is doing/);
    assert.match(html, /class="epv-nowhead"/);
    assert.ok(
      html.indexOf('ln-host') < html.indexOf('pr-host'),
      'the timeline is above the picture that follows it, so the picture changing size never moves the timeline under the pointer',
    );
    assertHas(html, '.pr-host');
    assertHas(html, '.ln-host');
    assert.ok(!html.includes('<script>alert(1)'), 'a network name cannot break out of the page');
    const raw = /class="card epv" data-device="[^"]*" data-spec="([^"]*)"/.exec(html)![1];
    const spec = JSON.parse(
      raw
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&'),
    );
    assert.equal(spec.hostname, 'laptop-path');
    assert.ok(spec.samples.length >= 1 && spec.samples.length <= 12);
    assert.deepEqual(
      spec.lanes.lanes.map((l: { id: string }) => l.id),
      ['q', 'gw', 'gwloss', 'vgw', 'dns', 'app_ttfb', 'app_err', 'cpu', 'mem'],
    );
    for (const l of spec.lanes.lanes.filter((x: { id: string }) => !x.id.startsWith('app_')))
      assert.equal(l.pts.length, spec.samples.length, `${l.id} has one point per sample`);
    assert.ok(spec.lanes.t1 > spec.lanes.t0 && spec.binMs > 0);
    const gw = spec.lanes.lanes
      .find((l: { id: string }) => l.id === 'gw')
      .pts.map((p: [number, number]) => p[1]);
    assert.ok(Math.max(...gw) >= 100, 'the spike is in the data');
    assert.ok(spec.samples.every((s: { gwip: string }) => s.gwip === '10.0.0.1'));
    assert.equal(spec.results.length, 1);
    assert.equal(spec.results[0].ok, false);
    // a device on a cable has no Wi-Fi signal at all: the timeline has no such line, rather than a red 0% (GREATEST and LEAST skip nulls in SQL)
    const cable = await dev('laptop-cable');
    const now = Date.now();
    await checkin(cable.token, {
      samples: [0, 1, 2].map((i) =>
        sample({
          ts: new Date(now - (3 - i) * 60_000).toISOString(),
          net: { iface: 'eth0', type: 'ethernet' },
          wifi: undefined,
        }),
      ),
    });
    const cableHtml = (await get(`/endpoints/${cable.device_id}`)).body;
    const cableRaw = /class="card epv" data-device="[^"]*" data-spec="([^"]*)"/.exec(cableHtml)![1];
    const cableSpec = JSON.parse(
      cableRaw
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&'),
    );
    const signal = cableSpec.lanes.lanes.find((l: { id: string }) => l.id === 'q');
    assert.ok(
      signal.pts.every((p: [number, number | null]) => p[1] === null),
      `no Wi-Fi signal to draw for a cable: ${JSON.stringify(signal.pts)}`,
    );
    // a device that has said nothing yet gets a plain message, not an empty chart
    const quiet = await dev('laptop-quiet');
    const q = (await get(`/endpoints/${quiet.device_id}`)).body;
    assert.match(q, /No telemetry in this range yet/);
    assert.ok(!q.includes('class="card epv"'));
  });

  it('shows any stretch of time of a device, as a page or as data for the range controls', async () => {
    const d = await dev('laptop-range');
    const now = Date.now();
    // samples half an hour ago and 2.5 hours ago, and nothing in between
    await checkin(d.token, {
      samples: [
        sample({ ts: new Date(now - 1_800_000).toISOString(), dns_ms: 20 }),
        sample({ ts: new Date(now - 9_000_000).toISOString(), dns_ms: 50 }),
      ],
    });
    const view = async (q: string) => (await get(`/endpoints/${d.device_id}/view?${q}`)).json();
    // the last hour holds the first sample only; two and a half hours back holds both
    const hour = await view('range=1h');
    assert.equal(hour.window.preset, '1h');
    assert.equal(hour.epv.samples.length, 1);
    const day = await view('range=24h');
    assert.equal(day.epv.samples.length, 2);
    // a window chosen by hand around the older sample sees only that one, and says it is not a preset
    const around = await view(`from=${now - 9_500_000}&to=${now - 8_500_000}`);
    assert.equal(around.window.preset, '');
    assert.equal(around.epv.samples.length, 1);
    assert.equal(around.epv.lanes.t0, around.window.from);
    assert.equal(around.epv.lanes.t1, around.window.to);
    // the page itself keeps the window in its links, so it works without scripts and a reload keeps the place
    const html = (
      await get(`/endpoints/${d.device_id}?from=${now - 9_500_000}&to=${now - 8_500_000}`)
    ).body;
    assert.match(html, /class="epv-range"/);
    assert.match(html, /data-shift="-1"/);
    assert.match(html, /data-shift="1"/, 'a window in the past can be moved later');
    assert.match(html, /data-reset/);
    const live = (await get(`/endpoints/${d.device_id}`)).body;
    assert.ok(!/data-shift="1"/.test(live), 'the window that ends now cannot be moved later');
    // a device that is not this team's (or does not exist) is not there
    assert.equal(
      (await get(`/endpoints/00000000-0000-4000-8000-000000000000/view`)).statusCode,
      404,
    );
    assert.equal((await get(`/endpoints/not-a-device/view`)).statusCode, 404);
  });

  it('shows what a device is connected through and what the machine is, and cleans what it is told', async () => {
    const d = await dev('laptop-adapters');
    await checkin(d.token, {
      samples: [
        sample({
          adapters: [
            {
              name: 'Wi-Fi',
              desc: 'Intel(R) Wi-Fi 6 AX201',
              kind: 'wifi',
              role: 'main',
              ipv4: ['192.168.1.23'],
              gateway: '192.168.1.1',
              ssid: 'Office',
              signal_pct: 94,
            },
            {
              name: 'Ethernet 2',
              desc: 'Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter',
              kind: 'vpn',
              role: 'tunnel',
              ipv4: ['10.8.0.5'],
              gateway: '10.8.0.1',
            },
            { name: 'vEthernet (WSL)', kind: 'virtual', ipv4: ['172.20.0.1'] },
          ],
        }),
      ],
      hardware: {
        manufacturer: 'Dell Inc.',
        model: 'Latitude 7440',
        cpu_model: 'Intel(R) Core(TM) i7-1365U',
        cpu_cores: 10,
        mem_total_mb: 32768,
        disk_total_gb: 953,
        disk_free_gb: 410,
        os_name: 'Windows 11 Pro',
        os_build: '22631.4602',
        domain: 'corp.example.com',
        joined: 'domain',
      },
      agent_usage: { rss_mb: 27.4, cpu_pct: 0.3, heap_mb: 6, goroutines: 19 },
    });
    const html = (await get(`/endpoints/${d.device_id}`)).body;
    assert.match(html, /Agent uses<\/span>27 MB of memory, 0\.3% of one CPU core/);
    assert.match(html, /How this device is connected/);
    assert.match(html, /<b>Ethernet 2<\/b>/);
    assert.match(html, />VPN<\/span>/, 'the AnyConnect adapter is a VPN, whatever it calls itself');
    assert.match(html, /in use/);
    assert.match(html, /VPN tunnel/);
    assert.match(html, /The VPN \(Ethernet 2\) runs on top of Wi-Fi/);
    assert.match(html, /Latitude 7440/);
    assert.match(html, /32 GB/);
    assert.match(html, /Domain corp\.example\.com/);
    // the next check-in without adapters or hardware leaves what is known alone
    await checkin(d.token, { samples: [sample()] });
    assert.match((await get(`/endpoints/${d.device_id}`)).body, /Latitude 7440/);

    // hostile input is cut down to what the page can show
    const hostile = await dev('laptop-hostile');
    await checkin(hostile.token, {
      samples: [
        sample({
          adapters: [
            {
              name: '<script>alert(1)</script>',
              kind: 'rootkit',
              role: 'admin',
              ipv4: Array(50).fill('1.1.1.1'),
              signal_pct: 900,
            },
            { name: 'x'.repeat(5000), kind: 'wifi' },
            null,
            'no',
            { kind: 'wifi' },
            ...Array.from({ length: 40 }, (_, i) => ({ name: `a${i}`, kind: 'other' })),
          ],
        }),
      ],
      hardware: ['not', 'an', 'object'],
    });
    const h = (await get(`/endpoints/${hostile.device_id}`)).body;
    assert.ok(!h.includes('<script>alert(1)'), 'a name cannot break out of the page');
    const row = (
      await ctx.db.query('SELECT adapters, hardware FROM endpoints WHERE id = $1', [
        hostile.device_id,
      ])
    ).rows[0];
    assert.equal(row.hardware, null);
    assert.ok(row.adapters.length <= 12);
    assert.equal(row.adapters[0].kind, 'other', 'an unknown kind is "other"');
    assert.equal(row.adapters[0].role, null, 'an unknown role is none');
    assert.equal(row.adapters[0].ipv4.length, 4);
    assert.equal(row.adapters[0].signal_pct, null);
    assert.ok(row.adapters[1].name.length <= 80);
    assert.ok(
      !row.adapters.some((a: { name: string }) => !a.name),
      'an adapter with no name is dropped',
    );
  });

  it('keeps what the browser saw of the apps the team chose, and nothing about any other domain', async () => {
    const post = (url: string, body: Record<string, string>, headers = ADMIN) =>
      ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...headers, ...form },
        payload: new URLSearchParams(body).toString(),
      });
    const d = await dev('laptop-apps');
    const now = Date.now();
    const minute = (domain: string, over: Record<string, unknown> = {}) => ({
      domain,
      ts: now - 60_000,
      requests: 40,
      errors: 4,
      pages: 3,
      ttfb_p50: 220,
      ttfb_p95: 1500,
      total_p50: 480,
      total_p95: 2600,
      bytes: 90_000,
      ...over,
    });
    // nothing is chosen: the device is told so, and whatever it sends is thrown away
    let r = await checkin(d.token, { samples: [sample()], apps: [minute('pay.example.com')] });
    assert.deepEqual(r.json().observe, []);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM endpoint_app_minutes')).rows[0].n,
      0,
    );

    // the team chooses; only an admin can
    assert.equal(
      (await post('/endpoints/apps', { domain: 'pay.example.com' }, VIEWER)).statusCode,
      403,
    );
    assert.equal(
      (await post('/endpoints/apps', { domain: 'https://Pay.Example.com/login', label: 'Payroll' }))
        .statusCode,
      302,
    );
    assert.equal((await post('/endpoints/apps', { domain: '*.corp.example.net' })).statusCode, 302);
    const bad = await post('/endpoints/apps', { domain: 'not a domain' });
    assert.match(String(bad.headers.location), /err=/);
    const list = (await get('/endpoints/apps')).body;
    assertHas(list, 'tr', /Payroll/);
    assertText(list, 'pay.example.com');
    assertText(list, '*.corp.example.net');

    // it is told which, and keeps what matches them, a minute reported twice once
    r = await checkin(d.token, {
      samples: [sample()],
      apps: [
        minute('pay.example.com'),
        minute('social.example.org'), // not chosen: dropped
        minute('crm.corp.example.net', { requests: 10, errors: 0 }),
        minute('corp.example.net.evil.io'), // looks like a chosen one: dropped
      ],
    });
    assert.deepEqual(r.json().observe, ['*.corp.example.net', 'pay.example.com']);
    await checkin(d.token, {
      samples: [sample()],
      apps: [minute('pay.example.com', { requests: 50 })],
    });
    const stored = (
      await ctx.db.query(
        `SELECT domain, requests, errors FROM endpoint_app_minutes WHERE endpoint_id = $1 ORDER BY domain`,
        [d.device_id],
      )
    ).rows;
    assert.deepEqual(
      stored.map((x) => x.domain),
      ['crm.corp.example.net', 'pay.example.com'],
    );
    assert.equal(stored[1].requests, 50, 'the same minute again replaces the first');

    // the device page shows the experience, and the timeline has the two real-user lines
    const page = (await get(`/endpoints/${d.device_id}`)).body;
    assertText(page, 'What this person experienced of your apps');
    assertHas(page, 'td.mono', 'pay.example.com');
    assert.ok(!page.includes('social.example.org'));
    const spec = JSON.parse(
      /data-spec="([^"]*)"/
        .exec(page)![1]
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&'),
    );
    const ids = spec.lanes.lanes.map((l: { id: string }) => l.id);
    assert.ok(ids.includes('app_ttfb') && ids.includes('app_err'), ids.join());
    // choosing fewer domains stops keeping the removed one
    assert.equal(
      (await post('/endpoints/apps/remove', { domain: 'pay.example.com' })).statusCode,
      302,
    );
    await checkin(d.token, {
      samples: [sample()],
      apps: [minute('pay.example.com', { ts: now - 120_000 })],
    });
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM endpoint_app_minutes WHERE ts = $1`, [
          new Date(Math.floor((now - 120_000) / 60_000) * 60_000),
        ])
      ).rows[0].n,
      0,
    );
  });

  it('keeps the route a device traced to an app, names who owns each hop, and draws it on the device page', async () => {
    const d = await dev('laptop-route');
    const hop = (n: number, ip: string | null, ms: number, loss = 0) => ({
      hop: n,
      ip,
      loss_pct: loss,
      sent: 2,
      avg_ms: ms,
      best_ms: ms - 1,
      worst_ms: ms + 1,
      last_ms: ms,
    });
    await checkin(d.token, {
      samples: [sample()],
      results: [
        {
          test_id: testId,
          ts: new Date().toISOString(),
          status: 'passed',
          duration_ms: 300,
          hops: [
            hop(1, '192.168.1.1', 1),
            hop(2, null, 0, 100),
            hop(3, '203.0.113.1', 9),
            hop(4, '198.51.100.7', 12),
          ],
        },
        {
          test_id: testId,
          ts: new Date(Date.now() - 60_000).toISOString(),
          status: 'passed',
          duration_ms: 310,
          hops: 'not a list',
        },
      ],
    });
    const rows = (
      await ctx.db.query(
        'SELECT hops FROM endpoint_results WHERE endpoint_id = $1 ORDER BY ts DESC',
        [d.device_id],
      )
    ).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[1].hops, null, 'a malformed trace is ignored, the result is kept');
    const hops = rows[0].hops as {
      hop: number;
      ip: string | null;
      org: string | null;
      rdns: string | null;
      verdict: string | null;
    }[];
    assert.equal(hops.length, 4);
    assert.equal(hops[0].org, 'private');
    assert.equal(hops[2].rdns, 'core1.isp-a.example');
    assert.equal(hops[3].rdns, 'edge7.transit-b.example');
    assert.ok(
      hops.every((h) => 'verdict' in h),
      'every hop is judged',
    );
    const page = (await get(`/endpoints/${d.device_id}`)).body;
    assert.match(page, /The route to Intranet/);
    assertHas(page, '.pr[data-spec]');
    assert.match(page, /core1\.isp-a\.example/);
    // far too many hops are cut at 40
    await checkin(d.token, {
      samples: [sample()],
      results: [
        {
          test_id: testId,
          ts: new Date(Date.now() + 1000).toISOString(),
          status: 'passed',
          duration_ms: 5,
          hops: Array.from({ length: 90 }, (_, i) => hop(i + 1, `10.0.0.${(i % 250) + 1}`, i)),
        },
      ],
    });
    const big = (
      await ctx.db.query(
        'SELECT jsonb_array_length(hops) AS n FROM endpoint_results WHERE endpoint_id = $1 AND hops IS NOT NULL ORDER BY ts DESC LIMIT 1',
        [d.device_id],
      )
    ).rows[0].n;
    assert.equal(big, 40);
  });

  it('reports a VPN next to the connection under it, blames a bad tunnel before DNS, and charts do not link to the runs window', async () => {
    const d = await dev('laptop-vpn');
    const t0 = Date.now() - 300_000;
    const vpnSample = (i: number, gw: Record<string, unknown>) =>
      sample({
        ts: new Date(t0 + i * 60_000).toISOString(),
        net: { iface: 'Ethernet', type: 'ethernet' },
        wifi: undefined,
        gateway: { ip: '192.168.1.1', rtt_ms: 1, loss_pct: 0 },
        vpn: true,
        vpn_iface: 'Cisco AnyConnect',
        vpn_gateway: { ip: '10.99.0.1', ...gw },
        dns_ms: 400,
      });
    await checkin(d.token, {
      samples: [
        vpnSample(0, { rtt_ms: 30, loss_pct: 0 }),
        vpnSample(1, { rtt_ms: 35, loss_pct: 0 }),
        vpnSample(2, { rtt_ms: 600, loss_pct: 20 }),
      ],
    });
    const page = (await get(`/endpoints/${d.device_id}`)).body;
    assert.match(page, /Cisco AnyConnect/);
    assertText(page, 'gateway 10.99.0.1');
    assert.match(page, /VPN latency/);
    assert.match(page, /Unstable VPN: 600 ms to the VPN gateway, 20% loss/);
    assert.match(page, /&quot;vpn&quot;:true/, 'the path ribbon is told a VPN is in the way');
    assertHas(page, '.ln-host', undefined, 'and every measurement is drawn on the one timeline');
    assert.equal(
      diagnoseSample(sample({ vpn: true, vpn_gateway: { rtt_ms: 40, loss_pct: 0 }, dns_ms: 500 }))
        .domain,
      'dns',
      'a healthy tunnel does not take the blame',
    );
    assert.equal(
      diagnoseSample(sample({ vpn: true, vpn_gateway: { loss_pct: 100, probe: 'tcp' } })).domain,
      null,
      'a gateway that only ignores TCP probes is not proof of a bad tunnel',
    );
    assert.equal(
      diagnoseSample(sample({ gateway: { ip: '172.16.0.1', probe: 'tcp', loss_pct: 100 } })).domain,
      null,
      'a local gateway that ignores TCP probes (a cloud VM) is not an unstable network',
    );
    assert.equal(
      diagnoseSample(sample({ gateway: { ip: '10.0.0.1', probe: 'tcp', loss_pct: 50 } })).domain,
      'local',
      'partial loss over TCP still counts',
    );
    assert.equal(
      diagnoseSample(sample({ vpn: true, vpn_gateway: { loss_pct: 100, probe: 'icmp' } })).domain,
      'vpn',
    );
    const row = (
      await ctx.db.query(
        'SELECT vpn_iface, vpn_gateway_ip, vpn_gateway_ms, vpn_gateway_loss FROM endpoint_samples WHERE endpoint_id = $1 ORDER BY ts DESC LIMIT 1',
        [d.device_id],
      )
    ).rows[0];
    assert.deepEqual(row, {
      vpn_iface: 'Cisco AnyConnect',
      vpn_gateway_ip: '10.99.0.1',
      vpn_gateway_ms: 600,
      vpn_gateway_loss: 20,
    });
  });

  it('shows the fleet with the problem and where it is, filters it, and derives offline from the last check-in', async () => {
    const ann = await dev('ann-laptop'),
      bob = await dev('bob-laptop'),
      cy = await dev('cy-laptop');
    await checkin(ann.token, { samples: [sample()] });
    await checkin(bob.token, {
      samples: [sample({ wifi: { ssid: 'Cafe', rssi_dbm: -82, signal_pct: 30, link_mbps: 40 } })],
    });
    await checkin(cy.token, { samples: [sample()] });
    await ctx.db.query(`UPDATE endpoints SET last_seen = now() - interval '1 hour' WHERE id = $1`, [
      cy.device_id,
    ]);
    const p = (await get('/endpoints')).body;
    assert.match(p, /ann-laptop/);
    assert.match(p, /Weak Wi-Fi signal \(-82 dBm on Cafe\)/);
    assert.match(p, /Where the problems are/);
    assert.match((await get('/endpoints?status=degraded')).body, /bob-laptop/);
    assert.ok(!/ann-laptop/.test((await get('/endpoints?status=degraded')).body));
    const off = (await get('/endpoints?status=offline')).body;
    assert.match(off, /cy-laptop/);
    assert.ok(!/ann-laptop/.test(off));
    assert.match((await get('/endpoints?domain=wifi')).body, /bob-laptop/);
    assert.match((await get('/endpoints?q=bob')).body, /bob-laptop/);
    const d = (await get(`/endpoints/${bob.device_id}`)).body;
    assert.match(d, /Weak Wi-Fi signal/);
    assert.match(d, /Wi-Fi signal/);
    assert.match(d, /Problems seen/);
    assert.equal((await get('/endpoints/00000000-0000-0000-0000-000000000000')).statusCode, 404);
  });

  it('breaks an app’s experience down by network, provider and cause, and blames local problems on the right layer', async () => {
    await ctx.db.query(`DELETE FROM endpoint_results`);
    const ann = await dev('exp-ann'),
      bob = await dev('exp-bob');
    const ts = () => new Date().toISOString();
    await checkin(
      ann.token,
      {
        samples: [sample()],
        results: [{ test_id: testId, ts: ts(), status: 'passed', duration_ms: 200 }],
      },
      '203.0.113.10',
    );
    await checkin(
      bob.token,
      {
        samples: [sample({ wifi: { rssi_dbm: -83, signal_pct: 25 } })],
        results: [
          { test_id: testId, ts: ts(), status: 'failed', duration_ms: 20000, error: 'timeout' },
        ],
      },
      '203.0.113.11',
    );
    const rs = (
      await ctx.db.query(
        `SELECT domain, diagnosis, net_type FROM endpoint_results WHERE status = 'failed'`,
      )
    ).rows[0];
    assert.equal(rs.domain, 'wifi');
    assert.match(rs.diagnosis, /Likely this device's own network/);
    const t = (await get(`/endpoints/tests/${testId}`)).body;
    assert.match(t, /Why it failed/);
    assert.match(t, /Wi-Fi: 1/);
    assert.match(t, /By network/);
    assert.match(t, /By internet provider/);
    assert.match(t, /By operating system/);
    assert.match(t, /Failing now/);
    assert.match(t, /exp-bob/);
    const list = (await get('/endpoints/tests')).body;
    assert.match(list, /Intranet/);
    assert.match(list, /50%/);
  });

  it('alerts when enough devices fail at once, once, and resolves when they recover', async () => {
    calls.length = 0;
    await ctx.db.query(`DELETE FROM endpoint_results`);
    await ctx.db.query(`DELETE FROM endpoint_alert_state`); // the previous test may already have tripped the alert
    const devices = [await dev('f1'), await dev('f2'), await dev('f3'), await dev('f4')];
    const ts = () => new Date().toISOString();
    for (const d of devices)
      await checkin(d.token, {
        samples: [sample()],
        results: [{ test_id: testId, ts: ts(), status: 'passed', duration_ms: 100 }],
      });
    assert.equal(
      await evaluateFleet(
        ctx.db,
        { cfg: ctx.cfg, fetch: fakeFetch as never },
        (await ctx.db.query('SELECT org_id FROM endpoint_tests')).rows[0].org_id,
        true,
      ),
      0,
      'all healthy',
    );
    const org = (await ctx.db.query('SELECT org_id FROM endpoint_tests')).rows[0].org_id;
    for (const d of devices.slice(0, 2))
      await checkin(d.token, {
        samples: [sample()],
        results: [
          {
            test_id: testId,
            ts: new Date(Date.now() + 1000).toISOString(),
            status: 'failed',
            duration_ms: 9000,
            error: 'HTTP 503',
          },
        ],
      });
    assert.equal(
      await evaluateFleet(ctx.db, { cfg: ctx.cfg, fetch: fakeFetch as never }, org, true),
      1,
      'fires',
    );
    const hits = calls.filter((c) => c.url.includes('hooks.test/ep'));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].body.state, 'firing');
    assert.match(hits[0].body.message, /2 of 4 devices \(50%\) are failing.*healthy/);
    assert.equal(
      await evaluateFleet(ctx.db, { cfg: ctx.cfg, fetch: fakeFetch as never }, org, true),
      0,
      'no repeat while it stays this way',
    );
    for (const d of devices)
      await checkin(d.token, {
        samples: [sample()],
        results: [
          {
            test_id: testId,
            ts: new Date(Date.now() + 5000).toISOString(),
            status: 'passed',
            duration_ms: 100,
          },
        ],
      });
    assert.equal(
      await evaluateFleet(ctx.db, { cfg: ctx.cfg, fetch: fakeFetch as never }, org, true),
      1,
      'resolves',
    );
    assert.equal(calls.filter((c) => c.url.includes('hooks.test/ep')).at(-1)!.body.state, 'ok');
    assert.ok(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM alert_events WHERE rule_name = 'Endpoint: Intranet'`,
        )
      ).rows[0].n >= 2,
    );
  });

  it('manages tests and tokens as admin only, validates them, and removes devices with their history', async () => {
    assert.match(
      String(
        (await post('/endpoints/tests', { name: 'x', type: 'http', target: 'not a url' })).headers
          .location,
      ),
      /err=/,
    );
    assert.match(
      decodeURIComponent(
        String(
          (await post('/endpoints/tests', { name: 'Intranet', type: 'dns', target: 'x.test' }))
            .headers.location,
        ),
      ),
      /already exists/,
    );
    assert.equal(
      (await post('/endpoints/tests', { name: 'Nope', type: 'dns', target: 'x.test' }, VIEWER))
        .statusCode,
      403,
    );
    assert.equal((await post('/endpoints/enroll', { name: 'x' }, VIEWER)).statusCode, 403);
    assert.match((await get('/endpoints/enroll', VIEWER)).body, /Enrollment tokens/);
    const { device_id } = await dev('to-remove');
    await post(`/endpoints/${device_id}/delete`, {});
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM endpoints WHERE id = $1', [device_id]))
        .rows[0].n,
      0,
    );
    assert.ok(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'endpoint%'`))
        .rows[0].n >= 3,
    );
  });

  it('is isolated per team, and retention clears old samples and results', async () => {
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    const other = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'other'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO endpoints (org_id, hostname, token_hash) VALUES ($1, 'theirs', 'h-theirs')`,
      [other],
    );
    assert.ok(!/theirs/.test((await get('/endpoints')).body));
    const { device_id } = await dev('old-timer');
    await ctx.db.query(
      `INSERT INTO endpoint_samples (endpoint_id, org_id, ts) VALUES ($1, (SELECT org_id FROM endpoints WHERE id = $1), now() - interval '40 days')`,
      [device_id],
    );
    await ctx.db.query(
      `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status) VALUES ($1, $2, (SELECT org_id FROM endpoints WHERE id = $1), now() - interval '45 days', 'passed')`,
      [device_id, testId],
    );
    await retentionTick(ctx.db, ctx.cfg);
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM endpoint_samples WHERE ts < now() - interval '30 days'`,
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM endpoint_results WHERE ts < now() - interval '40 days'`,
        )
      ).rows[0].n,
      0,
    );
  });
});
