import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { parseSysinfo, sysinfoRows } from '../src/agentsysinfo';

const report = {
  hostname: 'edge-1',
  os_name: 'Ubuntu 24.04.1 LTS',
  os_build: '6.8.0-45-generic',
  arch: 'amd64',
  manufacturer: 'Dell Inc.',
  model: 'PowerEdge R650',
  cpu_model: 'Intel(R) Xeon(R) Gold 6338',
  cpu_cores: 32,
  mem_total_mb: 131072,
  mem_limit_mb: 2048,
  disk_total_gb: 960,
  disk_free_gb: 412.5,
  container: true,
  boot_time: '2026-11-20T08:00:00Z',
  primary_ip: '10.20.30.40',
  interfaces: [
    { name: 'eth0', addresses: ['10.20.30.40/24', '2001:db8::7/64'] },
    { name: 'docker0', addresses: ['172.17.0.1/16'] },
  ],
  collected_at: '2026-12-03T01:00:00Z',
};

describe('what an agent says about its machine', () => {
  it('keeps what is true and readable, and says it in words', () => {
    const s = parseSysinfo(report)!;
    assert.equal(s.cpu_cores, 32);
    assert.equal(s.interfaces.length, 2);
    const rows = Object.fromEntries(sysinfoRows(s, Date.parse('2026-12-03T08:00:00Z')));
    assert.equal(rows['Operating system'], 'Ubuntu 24.04.1 LTS (6.8.0-45-generic) amd64');
    assert.equal(rows.Hardware, 'Dell Inc. PowerEdge R650');
    assert.equal(rows.Processor, 'Intel(R) Xeon(R) Gold 6338, 32 cores');
    assert.equal(rows.Memory, '128 GB, this agent limited to 2.0 GB');
    assert.equal(rows.Disk, '960 GB, 413 GB free');
    assert.equal(rows['Runs in'], 'a container');
    assert.equal(rows.Started, '13 days ago');
    assert.equal(rows['Address used for traffic'], '10.20.30.40');
  });

  it('leaves out what the agent could not find out, instead of printing blanks', () => {
    const rows = sysinfoRows(parseSysinfo({ os_name: 'Alpine Linux', cpu_cores: 1 })!);
    assert.deepEqual(rows, [
      ['Operating system', 'Alpine Linux'],
      ['Processor', '1 core'],
    ]);
  });

  it('is bounded and strips what does not belong, since a stored report is shown to others', () => {
    const s = parseSysinfo({
      ...report,
      hostname: `x${'y'.repeat(500)}\u001b[31m`,
      model: '<script>alert(1)</script>',
      cpu_cores: 1e12,
      mem_total_mb: -5,
      disk_total_gb: 'lots',
      boot_time: 'yesterday',
      primary_ip: 'not an address; drop table',
      interfaces: [
        ...Array.from({ length: 40 }, (_, i) => ({ name: `if${i}`, addresses: ['10.0.0.1/24'] })),
        { name: 'bad', addresses: ['javascript:alert(1)', '<b>'] },
      ],
    })!;
    assert.ok(s.hostname!.length <= 200 && !s.hostname!.includes('\u001b'));
    assert.equal(s.cpu_cores, null);
    assert.equal(s.mem_total_mb, null);
    assert.equal(s.disk_total_gb, null);
    assert.equal(s.boot_time, null);
    assert.equal(s.primary_ip, null);
    assert.equal(s.interfaces.length, 12);
    assert.ok(s.interfaces.every((i) => i.addresses.length <= 6 && i.name !== 'bad'));
  });

  it('keeps nothing when there is nothing usable', () => {
    for (const bad of [null, undefined, 'x', 5, [], {}, { container: true }, { interfaces: [] }])
      assert.equal(parseSysinfo(bad), null, JSON.stringify(bad));
  });
});

describe('the agent page shows the machine', () => {
  let ctx: TestCtx;
  let id: string;
  let token: string;
  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({ method: 'GET', url: '/agents', headers: ADMIN });
    assert.equal(r.statusCode, 200);
    token = 'syn_sysinfo_test_token';
    id = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id) SELECT 'edge-1', 'Dallas', encode(sha256($1::bytea), 'hex'), id FROM orgs WHERE slug = 'main' RETURNING id`,
        [token],
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });
  const beat = (body: Record<string, unknown>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: { authorization: `Bearer ${token}` },
      payload: { version: '1', hostname: 'edge-1', browser: false, ...body },
    });
  const panel = async () =>
    (await ctx.app.inject({ method: 'GET', url: `/agents/${id}/panel`, headers: ADMIN })).body;

  it('shows no machine section until the agent has reported one, and the card says so', async () => {
    assert.equal((await beat({})).statusCode, 200);
    assert.doesNotMatch(await panel(), /The machine/);
    const list = (await ctx.app.inject({ method: 'GET', url: '/agents', headers: ADMIN })).body;
    assert.match(list, /The machine is not reported yet/);
  });

  it('stores the report of a check-in and shows the facts and every address, internal ones included', async () => {
    assert.equal((await beat({ system: report })).statusCode, 200);
    const html = await panel();
    for (const text of [
      'Ubuntu 24.04.1 LTS',
      'Dell Inc. PowerEdge R650',
      'Intel(R) Xeon(R) Gold 6338, 32 cores',
      '128 GB, this agent limited to 2.0 GB',
      'a container',
      '10.20.30.40',
      '10.20.30.40/24, 2001:db8::7/64',
      '172.17.0.1/16',
    ])
      assert.ok(html.includes(text), `the panel shows ${text}`);
    assert.match(html, /The machine/);
  });

  it('keeps the last report when a check-in carries none, and ignores a malformed one', async () => {
    await beat({});
    await beat({ system: 'garbage' });
    await beat({ system: { interfaces: 'no' } });
    assert.ok((await panel()).includes('Dell Inc. PowerEdge R650'));
  });
});
