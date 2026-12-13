import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runCheck, runPage, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { assertHas, assertLacks } from './dom';

describe('smtp, ftp, sip, snmp, perf and DNS trace/DNSSEC checks', () => {
  let ctx: TestCtx;
  let api: Record<string, string>;
  const base = { interval_seconds: '60', timeout_seconds: '60', enabled: 'on', all_agents: 'on' };
  const post = (payload: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({ ...base, ...payload }),
    });
  const cfgOf = async (slug: string) =>
    (await ctx.db.query(`SELECT config, type FROM checks WHERE slug = $1`, [slug])).rows[0];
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
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'nt', $1, 'admin', 'test')`,
      [sha256('cs_nt')],
    );
    api = { authorization: 'Bearer cs_nt' };
    await post({ name: 'secret holder', slug: 'x', type: 'tcp', target: 'a.test:1' });
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'MAILPW', value: 'pw' }),
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('creates an smtp check, keeps the password as a secret reference, and validates', async () => {
    assert.equal(
      (
        await post({
          name: 'Mail',
          slug: 'mail',
          type: 'smtp',
          target: 'mail.example.com:587',
          cfg_starttls: 'on',
          cfg_username: 'u',
          cfg_password: '{{secret.MAILPW}}',
          cfg_rcpt_to: 'postmaster@example.com',
          cfg_expect_rcpt: 'accept',
          cfg_warn_days: '21',
        })
      ).statusCode,
      302,
    );
    const c = (await cfgOf('mail')).config;
    assert.deepEqual(
      [c.starttls, c.username, c.password, c.rcpt_to, c.warn_days],
      [true, 'u', '{{secret.MAILPW}}', 'postmaster@example.com', 21],
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad1',
          type: 'smtp',
          target: 'mail.example.com',
          cfg_rcpt_to: 'not-an-address',
        })
      ).body,
      /Recipient must be an email/,
    );
    assert.match(
      (await post({ name: 'Bad', slug: 'bad2', type: 'smtp', target: 'https://mail.example.com' }))
        .body,
      /SMTP target must be a host name/,
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad3',
          type: 'smtp',
          target: 'mail.example.com',
          cfg_password: '{{secret.NOPE}}',
        })
      ).body,
      /Unknown secret: NOPE/,
    );
  });

  it('creates ftp, sip and perf checks, with their own validation', async () => {
    assert.equal(
      (
        await post({
          name: 'Files',
          slug: 'files',
          type: 'ftp',
          target: 'ftp.example.com',
          cfg_tls: 'explicit',
          cfg_path: '/pub',
          cfg_min_bytes: '100',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(
      [(await cfgOf('files')).config.tls, (await cfgOf('files')).config.min_bytes],
      ['explicit', 100],
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad4',
          type: 'ftp',
          target: 'ftp.example.com',
          cfg_tls: 'magic',
        })
      ).body,
      /FTP security/,
    );
    assert.equal(
      (
        await post({
          name: 'PBX',
          slug: 'pbx',
          type: 'sip',
          target: 'sip.example.com:5060',
          cfg_transport: 'tcp',
          cfg_any_response: 'on',
          cfg_expect_status: '',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(
      [(await cfgOf('pbx')).config.transport, (await cfgOf('pbx')).config.any_response],
      ['tcp', true],
    );
    assert.equal(
      (
        await post({
          name: 'Voice',
          slug: 'voice',
          type: 'perf',
          target: 'branch.example.com:7070',
          cfg_mode: 'voice',
          cfg_seconds: '5',
          cfg_max_loss_pct: '1',
          cfg_min_mos: '4.0',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(
      [
        (await cfgOf('voice')).config.mode,
        (await cfgOf('voice')).config.max_loss_pct,
        (await cfgOf('voice')).config.min_mos,
      ],
      ['voice', 1, '4'],
    );
    assert.match(
      (await post({ name: 'Bad', slug: 'bad5', type: 'perf', target: 'branch.example.com' })).body,
      /host:port of an agent running the echo responder/,
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad6',
          type: 'perf',
          target: 'b.example.com:7070',
          cfg_min_mos: '9',
        })
      ).body,
      /between 1 and 4.5/,
    );
  });

  it('saves SNMPv3 settings and refuses the incomplete ones', async () => {
    const base = {
      name: 'V3',
      type: 'snmp',
      target: '10.0.0.2',
      cfg_version: '3',
      cfg_preset: 'system',
    };
    const r = await post({
      ...base,
      slug: 'v3ok',
      cfg_user: 'monitor',
      cfg_auth_protocol: 'sha256',
      cfg_auth_password: 'authpass1234',
      cfg_priv_protocol: 'aes',
      cfg_priv_password: 'longenough1',
    });
    assert.equal(r.statusCode, 302);
    const c = (await cfgOf('v3ok')).config;
    assert.equal(c.version, '3');
    assert.equal(c.user, 'monitor');
    assert.equal(c.auth_protocol, 'sha256');
    assert.equal(c.auth_password, 'authpass1234');
    assert.equal(c.priv_protocol, 'aes');
    assert.equal(c.community, undefined);
    assert.match((await post({ ...base, slug: 'v3a' })).body, /needs a user name/);
    assert.match(
      (await post({ ...base, slug: 'v3b', cfg_user: 'u', cfg_priv_password: 'longenough1' })).body,
      /needs an authentication password/,
    );
    assert.match(
      (await post({ ...base, slug: 'v3c', cfg_user: 'u', cfg_auth_password: 'short' })).body,
      /at least 8 characters/,
    );
  });

  it('saves a SIP registration test and asks for the username', async () => {
    const base = {
      name: 'Phones',
      type: 'sip',
      target: 'sip.example.com:5060',
      cfg_method: 'register',
    };
    assert.equal(
      (
        await post({
          ...base,
          slug: 'sipreg',
          cfg_username: 'alice',
          cfg_password: 'pw123456',
          cfg_domain: 'example.com',
          cfg_expires: '120',
        })
      ).statusCode,
      302,
    );
    const c = (await cfgOf('sipreg')).config;
    assert.deepEqual(
      [c.method, c.username, c.domain, c.expires, c.keep_registered],
      ['register', 'alice', 'example.com', 120, undefined],
    );
    assert.match((await post({ ...base, slug: 'sipbad' })).body, /needs a username/);
    assert.equal((await post({ ...base, slug: 'sipopt', cfg_method: 'options' })).statusCode, 302);
    assert.equal((await cfgOf('sipopt')).config.method, undefined);
  });

  it('parses SNMP OID lines with thresholds, presets and rates', async () => {
    const r = await post({
      name: 'Router',
      slug: 'router',
      type: 'snmp',
      target: '10.0.0.1',
      cfg_community: '{{secret.MAILPW}}',
      cfg_preset: 'interfaces',
      cfg_expect_up: 'eth0, Gi0/1',
      cfg_max_util_pct: '80',
      cfg_oids:
        '1.3.6.1.2.1.1.3.0 uptime min=1\n.1.3.6.1.4.1.2021.10.1.3.1 load one max=4\n1.3.6.1.2.1.2.2.1.10.1 rx rate max=1000000\n1.3.6.1.2.1.1.5.0 name equals=edge-1',
    });
    assert.equal(r.statusCode, 302);
    const c = (await cfgOf('router')).config;
    assert.deepEqual(c.oids, [
      { oid: '1.3.6.1.2.1.1.3.0', name: 'uptime', min: 1 },
      { oid: '1.3.6.1.4.1.2021.10.1.3.1', name: 'load one', max: 4 },
      { oid: '1.3.6.1.2.1.2.2.1.10.1', name: 'rx', rate: true, max: 1000000 },
      { oid: '1.3.6.1.2.1.1.5.0', name: 'name', equals: 'edge-1' },
    ]);
    assert.deepEqual([c.preset, c.expect_up, c.max_util_pct], ['interfaces', 'eth0, Gi0/1', 80]);
    assert.match(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${(await ctx.db.query(`SELECT id FROM checks WHERE slug = 'router'`)).rows[0].id}/edit`,
          headers: ADMIN,
        })
      ).body,
      /1\.3\.6\.1\.4\.1\.2021\.10\.1\.3\.1 load one max=4/,
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad7',
          type: 'snmp',
          target: '10.0.0.1',
          cfg_oids: 'sysName',
        })
      ).body,
      /not an OID/,
    );
    assert.match(
      (await post({ name: 'Bad', slug: 'bad8', type: 'snmp', target: '10.0.0.1' })).body,
      /at least one OID, or choose a preset/,
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad9',
          type: 'snmp',
          target: '10.0.0.1',
          cfg_oids: '1.3.6.1.2.1.1.3.0 up min=abc',
        })
      ).body,
      /needs a number/,
    );
  });

  it('takes the neighbours preset with what must be seen', async () => {
    const r = await post({
      name: 'Switch',
      slug: 'switch-nb',
      type: 'snmp',
      target: '10.0.0.2',
      cfg_preset: 'neighbors',
      cfg_expect_neighbors: 'core-sw-2, Gi0/7=edge-9',
      cfg_min_neighbors: '2',
    });
    assert.equal(r.statusCode, 302);
    const c = (await cfgOf('switch-nb')).config;
    assert.deepEqual(
      [c.preset, c.expect_neighbors, c.min_neighbors],
      ['neighbors', 'core-sw-2, Gi0/7=edge-9', 2],
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad-nb',
          type: 'snmp',
          target: '10.0.0.2',
          cfg_preset: 'neighbors',
          cfg_min_neighbors: '0',
        })
      ).body,
      /minimum number of neighbours/,
    );
  });

  it('sets DNS trace and DNSSEC modes', async () => {
    assert.equal(
      (
        await post({
          name: 'Trace',
          slug: 'trace',
          type: 'dns',
          target: 'example.com',
          cfg_mode: 'trace',
          cfg_record_type: 'A',
        })
      ).statusCode,
      302,
    );
    assert.equal((await cfgOf('trace')).config.trace, true);
    assert.equal(
      (
        await post({
          name: 'Sig',
          slug: 'sig',
          type: 'dns',
          target: 'example.com',
          cfg_mode: 'dnssec',
          cfg_warn_days: '10',
        })
      ).statusCode,
      302,
    );
    const c = (await cfgOf('sig')).config;
    assert.deepEqual([c.dnssec, c.warn_days, c.trace], [true, 10, undefined]);
    assert.equal(c.verify_chain, undefined, 'the chain check is off unless the form asks for it');
    await post({
      name: 'Sig2',
      slug: 'sig2',
      type: 'dns',
      target: 'example.com',
      cfg_mode: 'dnssec',
      cfg_verify_chain: 'on',
    });
    assert.equal((await cfgOf('sig2')).config.verify_chain, true);
    assert.equal(
      (
        await post({
          name: 'Plain',
          slug: 'plain',
          type: 'dns',
          target: 'example.com',
          cfg_mode: '',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(
      [(await cfgOf('plain')).config.trace, (await cfgOf('plain')).config.dnssec],
      [undefined, undefined],
    );
  });

  it('shows what each kind of run found', async () => {
    await ctx.db.query('UPDATE agents SET browser = true');
    const runs: Record<string, any> = {
      mail: {
        extensions: ['STARTTLS', 'AUTH'],
        days_left: 40,
        subject: 'mail.example.com',
        issuer: 'R3',
        not_after: '2027-01-01T00:00:00Z',
        tls_version: 'TLS 1.3',
        authenticated: true,
        rcpt_accepted: true,
      },
      files: { logged_in_as: 'bob', bytes: 1234 },
      pbx: {
        status_code: 200,
        reason: 'OK',
        server: 'FakePBX 1.0',
        allow: 'INVITE, OPTIONS',
        transport: 'UDP',
      },
      router: {
        values: [
          { name: 'uptime', oid: '1.3.6.1.2.1.1.3.0', value: '2h0m0s', ok: true },
          { name: 'load one', oid: '1.3.6.1.4.1.2021.10.1.3.1', value: '5', ok: false },
        ],
        cpu_load_pct: 12.5,
        interfaces: [
          {
            index: '1',
            name: 'eth0',
            up: true,
            in_bps: 2500000,
            out_bps: 900,
            speed_bps: 1e9,
            util_pct: 0.25,
            errors_per_s: 0,
          },
          {
            index: '2',
            name: 'eth1',
            up: false,
            in_bps: 0,
            out_bps: 0,
            speed_bps: 0,
            util_pct: 0,
            errors_per_s: 0,
          },
        ],
      },
      voice: {
        mode: 'voice',
        sent: 250,
        received: 247,
        loss_pct: 1.2,
        rtt_min_ms: 10,
        rtt_avg_ms: 12,
        rtt_max_ms: 30,
        jitter_ms: 1.5,
        mos: 4.31,
        r_factor: 91,
        out_of_order: 0,
        duplicates: 0,
        dest_loss_pct: 1.2,
      },
      trace: {
        zone: 'example.com',
        path: [
          {
            zone: '.',
            server: '198.41.0.4:53',
            ms: 12,
            result: 'delegates com to 13 name servers',
          },
          { zone: 'com.', server: '192.5.6.30:53', ms: 20, result: 'answer: 93.184.216.34' },
        ],
        name_servers: [
          { host: 'a.iana-servers.net.', ms: 9, answers: ['93.184.216.34'], serial: 'serial 2024' },
          { host: 'b.iana-servers.net.', ms: 0, error: 'no answer', answers: [] },
        ],
      },
      sig: {
        signed: true,
        validated: true,
        signer: 'example.com',
        algorithm: 13,
        key_tag: 55134,
        signature_expires: '2027-01-01T00:00:00Z',
        days_left: 30,
        ds_in_parent: true,
        resolver: '1.1.1.1:53',
        answers: ['93.184.216.34'],
      },
    };
    for (const [slug, data] of Object.entries(runs))
      await runCheck(ctx, slug, {
        data,
        duration_ms: 50,
        ...(slug === 'router'
          ? { status: 'failed', error: 'load one is 5, above the maximum 4' }
          : {}),
      });
    const expect: Record<string, RegExp[]> = {
      mail: [/Mail server/, /STARTTLS, AUTH/, /mail\.example\.com, issued by R3/, /accepted/],
      files: [/Signed in as/, /1,234 bytes/],
      pbx: [/200 OK/, /FakePBX 1\.0/, /INVITE, OPTIONS/],
      router: [
        /Values/,
        /load one/,
        /Interfaces/,
        /2\.5 Mbit\/s/,
        /0\.3%/,
        / down<\/td>/,
        /CPU load/,
      ],
      voice: [/Voice quality/, /247 of 250/, /4\.31 excellent/, /1\.5 ms/],
      trace: [
        />Trace</,
        /delegates com to 13 name servers/,
        /Authoritative servers for example\.com/,
        /no answer/,
        /serial 2024/,
      ],
      sig: [/DNSSEC/, /55134/, /Signed by/],
    };
    for (const [slug, res] of Object.entries(expect)) {
      const body = await page(slug);
      for (const re of res) assert.match(body, re, `${slug}: ${re}`);
    }
  });

  it('perf runs feed the destination-loss alert rules', async () => {
    assert.equal(
      (
        await ctx.db.query(
          `SELECT dest_loss_pct FROM runs WHERE test_id = 'voice' ORDER BY ts DESC LIMIT 1`,
        )
      ).rows[0].dest_loss_pct,
      1.2,
    );
  });

  it('the API accepts the new types and their config', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: {
        name: 'Api snmp',
        slug: 'api-snmp',
        type: 'snmp',
        target: '10.1.1.1',
        interval_seconds: 60,
        config: {
          preset: 'system',
          oids: JSON.stringify([{ oid: '1.3.6.1.2.1.1.3.0', name: 'uptime', min: 1 }]),
        },
      },
    });
    assert.equal(r.statusCode, 201, r.body);
    assert.deepEqual((await cfgOf('api-snmp')).config.oids, [
      { oid: '1.3.6.1.2.1.1.3.0', name: 'uptime', min: 1 },
    ]);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/org/checks',
          headers: api,
          payload: { name: 'Bad type', type: 'telnet', target: 'x', interval_seconds: 60 },
        })
      ).statusCode,
      400,
    );
  });

  it('has one Devices control: one ticked is the single device, none or Desktop alone is no emulation, several run the test on each', async () => {
    const mk = (
      slug: string,
      devices: string[] | string | undefined,
      extra: Record<string, string> = {},
    ) =>
      post({
        name: slug,
        slug,
        type: 'browser',
        target: 'https://x.test',
        cfg_spec: 'x.spec.ts',
        ...(devices === undefined ? {} : { cfg_devices: devices as never }),
        ...extra,
      } as unknown as Record<string, string>);
    assert.equal((await mk('one-dev', ['iPhone 13'])).statusCode, 302);
    const one = (await cfgOf('one-dev')).config;
    assert.equal(one.device, 'iPhone 13', 'a single device is stored as the plain setting');
    assert.equal(one.devices, undefined);
    assert.equal((await mk('desk-only', ['Desktop'])).statusCode, 302);
    const desk = (await cfgOf('desk-only')).config;
    assert.deepEqual(
      [desk.device, desk.devices],
      [undefined, undefined],
      'Desktop alone is no emulation',
    );
    assert.equal((await mk('no-dev', undefined)).statusCode, 302);
    assert.deepEqual(
      [(await cfgOf('no-dev')).config.device, (await cfgOf('no-dev')).config.devices],
      [undefined, undefined],
    );
    assert.equal(
      (await mk('multi-dev', ['iPhone 13', 'Pixel 7'], { cfg_device: 'iPad Pro 11' })).statusCode,
      302,
    );
    const multi = (await cfgOf('multi-dev')).config;
    assert.deepEqual(multi.devices, ['iPhone 13', 'Pixel 7']);
    assert.equal(multi.device, undefined, 'the list wins over a single device sent beside it');
    assert.equal((await mk('api-single', undefined, { cfg_device: 'Pixel 5' })).statusCode, 302);
    assert.equal(
      (await cfgOf('api-single')).config.device,
      'Pixel 5',
      'the single setting is still accepted',
    );
  });

  it('shows one Devices control on the form, with a check made with a single device already ticked', async () => {
    const edit = async (slug: string) => {
      const id = (await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [slug])).rows[0].id;
      return (await ctx.app.inject({ method: 'GET', url: `/checks/${id}/edit`, headers: ADMIN }))
        .body;
    };
    const page = await edit('one-dev');
    assertHas(page, 'input[name="cfg_devices"][value="iPhone 13"][checked]');
    assertLacks(page, 'select[name="cfg_device"]');
    assertLacks(page, 'input[name="cfg_devices"][value="Pixel 7"][checked]');
    assert.equal(
      (page.match(/Run on several devices/g) ?? []).length,
      0,
      'no second control for the same thing',
    );
  });

  it('browser checks can run on several devices; the result shows each device', async () => {
    assert.equal(
      (
        await post({
          name: 'Matrix',
          slug: 'matrix',
          type: 'browser',
          target: 'https://x.test',
          cfg_spec: 'x.spec.ts',
          cfg_devices: ['Desktop', 'iPhone 13', 'Pixel 7'] as never,
        })
      ).statusCode,
      302,
    );
    assert.deepEqual((await cfgOf('matrix')).config.devices, ['Desktop', 'iPhone 13', 'Pixel 7']);
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad10',
          type: 'browser',
          target: 'https://x.test',
          cfg_spec: 'x.spec.ts',
          cfg_devices: 'Desktop,Nokia 3310',
        })
      ).body,
      /Unknown device &quot;Nokia 3310&quot;|Unknown device "Nokia 3310"/,
    );
    assert.match(
      (
        await post({
          name: 'Bad',
          slug: 'bad11',
          type: 'browser',
          target: 'https://x.test',
          cfg_spec: 'x.spec.ts',
          cfg_devices: 'iPhone SE,iPhone 13,iPhone 14,Pixel 5,Pixel 7,Moto G4,Galaxy S9+',
        })
      ).body,
      /up to 6 devices/,
    );
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: {
        name: 'Api matrix',
        slug: 'api-matrix',
        type: 'browser',
        target: 'https://x.test',
        interval_seconds: 60,
        config: { spec: 'x.spec.ts', devices: ['Desktop', 'iPad Pro 11'] },
      },
    });
    assert.equal(r.statusCode, 201, r.body);
    assert.deepEqual((await cfgOf('api-matrix')).config.devices, ['Desktop', 'iPad Pro 11']);
    const edit = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${(await ctx.db.query(`SELECT id FROM checks WHERE slug = 'matrix'`)).rows[0].id}/edit`,
        headers: ADMIN,
      })
    ).body;
    assertHas(edit, '[value="iPhone 13"][checked]');
    assert.ok(!/value="Moto G4" checked/.test(edit));
    await runCheck(ctx, 'matrix', {
      status: 'failed',
      error: 'iPhone 13: expected Hello',
      data: {
        devices: [
          { device: 'Desktop', status: 'passed', duration_ms: 900 },
          { device: 'iPhone 13', status: 'failed', duration_ms: 1200, error: 'expected Hello' },
          { device: 'Pixel 7', status: 'passed', duration_ms: 1100 },
        ],
      },
    });
    const body = await page('matrix');
    for (const re of [/<h2>Devices<\/h2>/, /iPhone 13/, /expected Hello/, /Pixel 7/])
      assert.match(body, re);
  });

  it('traceparent: a per-check option, and the run shows its trace id with a link when a template is set', async () => {
    assert.equal(
      (
        await post({
          name: 'Traced',
          slug: 'traced',
          type: 'http',
          target: 'https://x.test',
          cfg_traceparent: 'on',
        })
      ).statusCode,
      302,
    );
    assert.equal((await cfgOf('traced')).config.traceparent, true);
    assert.equal(
      (await post({ name: 'Untraced', slug: 'untraced', type: 'http', target: 'https://x.test' }))
        .statusCode,
      302,
    );
    assert.equal((await cfgOf('untraced')).config.traceparent, undefined);
    const id = '4bf92f3577b34da6a3ce929d0e0e4736';
    await runCheck(ctx, 'traced', { data: { status_code: 200, trace_id: id } });
    assert.match(
      await page('traced'),
      new RegExp(
        `Trace <span class="mono"[^>]*>${id}</span> · set <span class="mono">TRACE_URL_TEMPLATE</span> to link it`,
      ),
    );
    const { setTraceTemplate } = await import('../src/views');
    setTraceTemplate('https://tempo.example.com/trace/{{trace_id}}');
    try {
      assert.match(
        await page('traced'),
        new RegExp(`href="https://tempo\\.example\\.com/trace/${id}"`),
      );
      const uid = (
        await ctx.db.query(`SELECT uid FROM runs WHERE test_id = 'traced' ORDER BY ts DESC LIMIT 1`)
      ).rows[0].uid;
      assert.match(
        (await runPage(ctx.app, uid)).body,
        new RegExp(`https://tempo\\.example\\.com/trace/${id}`),
      );
      setTraceTemplate('javascript:alert(1)//{{trace_id}}'); // only http(s) templates are accepted
      assert.ok(!/javascript:alert/.test(await page('traced')));
    } finally {
      setTraceTemplate('');
    }
  });
});
