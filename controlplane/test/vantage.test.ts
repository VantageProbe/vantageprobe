import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, basic, enc, form, makeApp, type TestCtx } from './helpers';
import {
  CITIES,
  cityByName,
  placeFromText,
  CLOUD_REGIONS,
  locate,
  mapPosition,
  readReported,
} from '../src/regions';
import { agentState, markers } from '../src/mappage';
import { assertHas, assertLacks } from './dom';

describe('the region catalog', () => {
  it('places a provider region in its city, and nothing it does not know', () => {
    assert.deepEqual(locate('aws', 'eu-central-1'), { city: 'Frankfurt', lat: 50.11, lon: 8.68 });
    assert.equal(locate('AWS', 'US-EAST-1')!.city, 'Ashburn, Virginia');
    assert.equal(locate('gcp', 'asia-northeast1')!.city, 'Tokyo');
    assert.equal(locate('azure', 'westeurope')!.city, 'Amsterdam');
    assert.equal(locate('digitalocean', 'nyc3')!.city, 'New York');
    assert.equal(locate('hetzner', 'fsn1')!.city, 'Falkenstein');
    for (const [p, r] of [
      ['aws', 'mars-1'],
      ['nobody', 'eu-central-1'],
      [null, 'x'],
      ['aws', null],
      ['aws', undefined],
      ['', ''],
    ] as [string | null, string | null | undefined][])
      assert.equal(locate(p, r), null, `${p}/${r}`);
  });
  it('has sensible coordinates everywhere, and cities to choose from', () => {
    for (const [prov, regions] of Object.entries(CLOUD_REGIONS))
      for (const [r, p] of Object.entries(regions))
        assert.ok(Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && p.city, `${prov} ${r}`);
    assert.ok(CITIES.length > 80);
    assert.deepEqual(
      CITIES.map((c) => c.city),
      [...CITIES.map((c) => c.city)].sort((a, b) => a.localeCompare(b)),
    );
    assert.equal(new Set(CITIES.map((c) => c.city)).size, CITIES.length, 'no city twice');
    assert.equal(cityByName(' frankfurt ')!.lat, 50.11);
    assert.equal(cityByName('Atlantis'), null);
  });
  it('projects like the map picture: 84°N at the top, 58°S at the bottom, the date line at the edges', () => {
    assert.deepEqual(mapPosition(84, -180), { x: 0, y: 0 });
    assert.deepEqual(mapPosition(-58, 180), { x: 100, y: 100 });
    assert.deepEqual(mapPosition(0, 0), { x: 50, y: 59.15 });
    assert.deepEqual(
      mapPosition(-80, 0),
      { x: 50, y: 100 },
      'south of the picture sits at its edge',
    );
    const f = mapPosition(50.11, 8.68);
    assert.ok(f.x > 52 && f.x < 53 && f.y > 23 && f.y < 25);
  });
});

describe('the one location field', () => {
  it('reads a city however it is typed: case, accents, a country after it, a short start', () => {
    assert.deepEqual(placeFromText('frankfurt'), {
      lat: 50.11,
      lon: 8.68,
      label: 'Frankfurt',
      from: 'city',
    });
    assert.equal((placeFromText('São Paulo') as { label: string }).label, 'São Paulo');
    assert.equal(
      (placeFromText('sao paulo') as { label: string }).label,
      'São Paulo',
      'accents do not matter',
    );
    assert.equal(
      (placeFromText('Montreal, Canada') as { label: string }).label,
      'Montréal',
      'a country after the comma is ignored',
    );
    assert.equal(
      (placeFromText('Ho Chi') as { label: string }).label,
      'Ho Chi Minh City',
      'an unambiguous start is enough',
    );
    const amb = placeFromText('san');
    assert.equal(typeof amb, 'string', 'an ambiguous start is not guessed');
  });

  it('reads coordinates, with N/S/E/W if given, and names the place after the site rather than asking for a name', () => {
    assert.deepEqual(placeFromText('50.11, 8.68', 'Frankfurt DC'), {
      lat: 50.11,
      lon: 8.68,
      label: 'Frankfurt DC',
      from: 'coordinates',
    });
    assert.equal(
      (placeFromText('50.11, 8.68') as { label: string }).label,
      '50.1, 8.7',
      'no site: the coordinates name it',
    );
    const sw = placeFromText('33.87 S 151.21 E') as { lat: number; lon: number };
    assert.deepEqual([sw.lat, sw.lon], [-33.87, 151.21]);
    const w = placeFromText('40.71N,74.01W') as { lat: number; lon: number };
    assert.deepEqual([w.lat, w.lon], [40.71, -74.01]);
    assert.equal(typeof placeFromText('91, 10'), 'string');
    assert.equal(typeof placeFromText('10, 181'), 'string');
  });

  it('says what is wrong, and suggests what was probably meant', () => {
    assert.match(placeFromText('') as string, /Type a city/);
    assert.match(placeFromText('Frankfrt') as string, /not a city we know/);
    assert.match(
      placeFromText('San') as string,
      /did you mean San /,
      'an ambiguous start suggests the cities it could be',
    );
    assert.equal(
      (placeFromText('Ber') as { label: string }).label,
      'Berlin',
      'an unambiguous start is taken',
    );
  });

  it('knows the big cities of every continent, so most places resolve without coordinates', () => {
    for (const c of [
      'London',
      'New York',
      'Tokyo',
      'Sydney',
      'Johannesburg',
      'São Paulo',
      'Mumbai',
      'Dubai',
      'Singapore',
      'Toronto',
    ])
      assert.ok(cityByName(c), c);
    assert.ok(CITIES.length >= 150, `${CITIES.length} cities`);
  });

  it('takes a place in words from an agent: the city is resolved here, the label is optional', () => {
    const r = readReported({ location: { text: 'Berlin' } });
    assert.deepEqual(r.place, { lat: 52.52, lon: 13.4, label: 'Berlin', source: 'declared' });
    assert.equal(
      readReported({ location: { text: 'Berlin', label: 'Berlin office' } }).place?.label,
      'Berlin office',
    );
    assert.equal(
      readReported({ location: { text: 'Nowhereville' } }).place,
      null,
      'a place that is not known is not invented',
    );
  });
});

describe('what an agent reports about where it is', () => {
  it('reads a cloud region, declared coordinates, and ignores junk', () => {
    assert.deepEqual(readReported({ cloud: { provider: 'aws', region: 'eu-central-1' } }), {
      provider: 'aws',
      region: 'eu-central-1',
      place: { lat: 50.11, lon: 8.68, label: 'Frankfurt', source: 'detected' },
    });
    const d = readReported({
      cloud: { provider: 'aws', region: 'eu-central-1' },
      location: { lat: 52.52, lon: 13.4, label: 'Berlin office' },
    });
    assert.deepEqual(
      d.place,
      { lat: 52.52, lon: 13.4, label: 'Berlin office', source: 'declared' },
      'coordinates the operator gave win over the region',
    );
    assert.deepEqual(readReported({ location: { lat: '10.5', lon: '-20' } }).place, {
      lat: 10.5,
      lon: -20,
      label: '10.5, -20.0',
      source: 'declared',
    });
    const unknown = readReported({ cloud: { provider: 'aws', region: 'xx-new-9' } });
    assert.deepEqual([unknown.provider, unknown.region, unknown.place], ['aws', 'xx-new-9', null]);
    for (const junk of [
      null,
      undefined,
      'x',
      5,
      [],
      {},
      { cloud: 'aws' },
      { cloud: { provider: '<b>', region: 'a b' } },
      { location: { lat: 95, lon: 0 } },
      { location: { lat: 'x', lon: 1 } },
      { location: { lat: null, lon: null } },
      { location: { lat: '', lon: '' } },
    ]) {
      const r = readReported(junk);
      assert.deepEqual([r.provider, r.region, r.place], [null, null, null], JSON.stringify(junk));
    }
    assert.equal(
      readReported({ location: { lat: 1, lon: 2, label: 'x'.repeat(300) } }).place!.label.length,
      80,
    );
  });
});

describe('vantage points on the control plane', () => {
  let ctx: TestCtx;
  let id = '';
  let org = '';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const beat = (body: Record<string, unknown>, headers = AGENT_AUTH) =>
    ctx.app.inject({ method: 'POST', url: '/api/v1/agent/heartbeat', headers, payload: body });
  const agent = async () =>
    (
      await q(
        'SELECT provider, region, lat, lon, location_label, location_source FROM agents WHERE id = $1',
        [id],
      )
    ).rows[0];
  const post = (url: string, body: Record<string, string>, headers = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...headers, ...form }, payload: enc(body) });
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });

  before(async () => {
    ctx = await makeApp();
    id = (await q(`SELECT id FROM agents WHERE name = 'local'`)).rows[0].id;
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('places an agent from the cloud region it reports, then keeps it when later heartbeats say nothing', async () => {
    assert.equal(
      (
        await beat({
          version: '1',
          hostname: 'h',
          cloud: { provider: 'aws', region: 'eu-central-1', zone: 'eu-central-1b' },
        })
      ).statusCode,
      200,
    );
    let a = await agent();
    assert.deepEqual(
      [a.provider, a.region, a.lat, a.lon, a.location_label, a.location_source],
      ['aws', 'eu-central-1', 50.11, 8.68, 'Frankfurt', 'detected'],
    );
    await beat({ version: '1', hostname: 'h' });
    a = await agent();
    assert.deepEqual(
      [a.provider, a.location_label],
      ['aws', 'Frankfurt'],
      'a heartbeat with nothing to say changes nothing',
    );
    await beat({
      version: '1',
      hostname: 'h',
      cloud: { provider: 'gcp', region: 'asia-northeast1' },
    });
    a = await agent();
    assert.deepEqual(
      [a.provider, a.location_label],
      ['gcp', 'Tokyo'],
      'moving to another region moves the agent',
    );
  });

  it('prefers coordinates the operator gave, and records a region it cannot place without inventing a place', async () => {
    await beat({
      version: '1',
      hostname: 'h',
      cloud: { provider: 'aws', region: 'eu-central-1' },
      location: { lat: 52.52, lon: 13.4, label: 'Berlin office' },
    });
    let a = await agent();
    assert.deepEqual(
      [a.location_label, a.location_source, a.lat],
      ['Berlin office', 'declared', 52.52],
    );
    await q(
      'UPDATE agents SET lat = NULL, lon = NULL, location_label = NULL, location_source = NULL',
    );
    await beat({ version: '1', hostname: 'h', cloud: { provider: 'aws', region: 'xx-new-9' } });
    a = await agent();
    assert.deepEqual(
      [a.region, a.lat, a.location_label, a.location_source],
      ['xx-new-9', null, null, null],
    );
    await beat({
      version: '1',
      hostname: 'h',
      cloud: { provider: '<script>', region: 'a b' },
      location: { lat: 999, lon: 0 },
    });
    a = await agent();
    assert.equal(a.region, 'xx-new-9', 'junk is ignored');
  });

  it('lets someone place an agent by city or coordinates, keeps that against what the agent says, and can hand it back', async () => {
    assert.equal((await post(`/agents/${id}/location`, { city: 'Singapore' })).statusCode, 302);
    let a = await agent();
    assert.deepEqual(
      [a.location_label, a.location_source, a.lat, a.lon],
      ['Singapore', 'manual', 1.35, 103.82],
    );
    await beat({
      version: '1',
      hostname: 'h',
      cloud: { provider: 'aws', region: 'eu-central-1' },
      location: { lat: 1, lon: 1 },
    });
    a = await agent();
    assert.deepEqual(
      [a.location_label, a.location_source, a.provider],
      ['Singapore', 'manual', 'aws'],
      'a place set manually is not replaced',
    );
    assert.equal(
      (await post(`/agents/${id}/location`, { lat: '47.37', lon: '8.54', label: 'Zurich rack 4' }))
        .statusCode,
      302,
    );
    a = await agent();
    assert.deepEqual([a.location_label, a.lat], ['Zurich rack 4', 47.37]);
    assert.equal((await post(`/agents/${id}/location`, { reset: '1' })).statusCode, 302);
    a = await agent();
    assert.deepEqual(
      [a.location_label, a.location_source],
      ['Frankfurt', 'detected'],
      'back to what its cloud region says',
    );
    await q(`UPDATE agents SET provider = NULL, region = NULL WHERE id = $1`, [id]);
    await post(`/agents/${id}/location`, { city: 'Lagos' });
    await post(`/agents/${id}/location`, { reset: '1' });
    a = await agent();
    assert.deepEqual(
      [a.lat, a.location_label, a.location_source],
      [null, null, null],
      'with no region to fall back on, no place',
    );
  });

  it('refuses a city that is not in the list, bad coordinates and an empty form, and shows why', async () => {
    for (const [body, re] of [
      [{ city: 'Atlantis' }, /not a city we know/],
      [{ lat: '95', lon: '10' }, /Latitude is from -90 to 90/],
      [{ lat: '10' }, /both as numbers/],
      [{ lat: 'x', lon: 'y' }, /both as numbers/],
      [{}, /Type a city/],
      [{ location: 'Atlantis' }, /not a city we know/],
      [{ location: '95, 10' }, /Latitude is from -90 to 90/],
    ] as [Record<string, string>, RegExp][]) {
      const r = await post(`/agents/${id}/location`, body);
      assert.equal(r.statusCode, 400);
      assert.match(r.body, re);
    }
    assert.equal((await post('/agents/not-an-id/location', { city: 'Lagos' })).statusCode, 404);
    assert.equal(
      (await post(`/agents/${id}/location`, { city: 'Lagos' }, basic('viewer', 'viewerpass1')))
        .statusCode,
      403,
    );
  });

  it('takes the one location field: a city fills in its coordinates, coordinates take the site as their name', async () => {
    assert.equal((await post(`/agents/${id}/location`, { location: 'Sydney' })).statusCode, 302);
    let a = await agent();
    assert.deepEqual(
      [a.location_label, a.location_source, a.lat, a.lon],
      ['Sydney', 'manual', -33.87, 151.21],
    );
    await q(`UPDATE agents SET site = 'Rack 4, Zurich' WHERE id = $1`, [id]);
    assert.equal(
      (await post(`/agents/${id}/location`, { location: '47.37, 8.54' })).statusCode,
      302,
    );
    a = await agent();
    assert.deepEqual(
      [a.location_label, a.lat, a.lon],
      ['Rack 4, Zurich', 47.37, 8.54],
      'named after its site: no extra name to type',
    );
    assert.equal((await post(`/agents/${id}/location`, { reset: '1' })).statusCode, 302);
  });

  it('places an agent from the moment it is added', async () => {
    const add = (b: Record<string, string>) =>
      post('/agents', { name: '', site: 'Berlin office', ...b });
    const loc = async (name: string) =>
      (
        await q('SELECT lat, lon, location_label, location_source FROM agents WHERE name = $1', [
          name,
        ])
      ).rows[0];
    assert.equal((await add({ name: 'ber-1', city: 'Berlin' })).statusCode, 200);
    assert.deepEqual(await loc('ber-1'), {
      lat: 52.52,
      lon: 13.4,
      location_label: 'Berlin',
      location_source: 'manual',
    });
    assert.equal(
      (await add({ name: 'ber-2', lat: '52.4', lon: '13.1', label: 'Potsdam rack' })).statusCode,
      200,
    );
    assert.deepEqual(await loc('ber-2'), {
      lat: 52.4,
      lon: 13.1,
      location_label: 'Potsdam rack',
      location_source: 'manual',
    });
    assert.equal((await add({ name: 'ber-3' })).statusCode, 200);
    assert.deepEqual(
      await loc('ber-3'),
      { lat: null, lon: null, location_label: null, location_source: null },
      'no place asked for, none made up',
    );
    for (const [b, re] of [
      [{ name: 'ber-4', city: 'Atlantis' }, /not a city we know/],
      [{ name: 'ber-5', lat: '99', lon: '1' }, /Latitude is from -90 to 90/],
      [{ name: 'ber-6', lat: '5' }, /both as numbers/],
    ] as [Record<string, string>, RegExp][]) {
      const r = await add(b);
      assert.equal(r.statusCode, 400);
      assert.match(r.body, re);
    }
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM agents WHERE name IN ('ber-4','ber-5','ber-6')`))
        .rows[0].n,
      0,
      'nothing is created from a form that was wrong',
    );
    assert.match((await get('/agents')).body, /Where is it\? \(optional, for the map\)/);
    await q(`DELETE FROM agents WHERE name LIKE 'ber-%'`);
  });

  it('draws the map: one marker per place, the worst state at each, and says who is missing', async () => {
    await q('DELETE FROM agents WHERE name <> $1', ['local']);
    const mk = (
      name: string,
      site: string,
      lat: number | null,
      lon: number | null,
      label: string | null,
      seen: string,
    ) =>
      q(
        `INSERT INTO agents (name, site, token_hash, org_id, lat, lon, location_label, location_source, provider, region, last_seen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'aws','eu-central-1', ${seen})`,
        [name, site, `h-${name}`, org, lat, lon, label, lat === null ? null : 'detected'],
      );
    await q(
      `UPDATE agents SET lat = 50.11, lon = 8.68, location_label = 'Frankfurt', location_source = 'detected', last_seen = now() WHERE id = $1`,
      [id],
    );
    await mk('fra-2', 'Frankfurt', 50.11, 8.68, 'Frankfurt', 'now()');
    await mk('sin', 'Singapore', 1.35, 103.82, 'Singapore', `now() - interval '1 hour'`);
    await mk('nowhere', 'Home lab', null, null, null, 'now()');
    const page = (await get('/map')).body;
    assert.equal(
      (page.match(/class="mk /g) ?? []).length,
      2,
      'Frankfurt (two agents) and Singapore',
    );
    assertHas(page, '.mk.s-ok[title="Frankfurt: 2 agents"]');
    assertHas(page, '.mk.s-bad[title="Singapore: 1 agent, 1 with a problem"]');
    assertHas(page, 'b', '2');
    assert.match(page, /offline, last seen/);
    assert.match(page, /1 agent without a location: nowhere/);
    assert.match(page, /2 places|3 agents in 2 places, 1 with a problem/);
    assert.match(page, /wmap-land/);
    assert.match(page, /Health of each place/);
    assertHas(page, '.plist li#p2.s-bad');
    assert.match(page, /of \d+ agents? online/);
    const a = await get('/map', basic('viewer', 'viewerpass1'));
    assert.equal(a.statusCode, 200);
  });

  it('shows what each place sees of one check', async () => {
    await post('/checks', {
      name: 'Shop',
      type: 'http',
      target: 'https://shop.example.com',
      interval_seconds: '60',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
    });
    const c = (await q(`SELECT id FROM checks WHERE name = 'Shop'`)).rows[0].id;
    const sin = (await q(`SELECT id FROM agents WHERE name = 'sin'`)).rows[0].id;
    await q(`UPDATE agents SET last_seen = now() WHERE id = $1`, [sin]);
    await q(
      `INSERT INTO run_latest (check_id, agent_uuid, org_id, uid, ts, status, error, duration_ms, agent_name) VALUES ($1,$2,$3,'job-1',now(),'failed','connection refused',null,'sin'), ($1,$4,$3,'job-2',now(),'passed',null,120,'local')`,
      [c, sin, org, id],
    );
    const health = (await get('/map')).body;
    assert.match(health, /1 of 1 check failing: Shop/, 'the default view says which checks fail');
    assert.match(health, /online, its check passes/);
    assertHas(health, '.mk.s-warn[title^="Singapore"]');
    const page = (await get(`/map?check=${c}`)).body;
    assert.match(page, /What each place sees of Shop/);
    assert.match(page, /selected/);
    assert.match(page, /failed: connection refused/);
    assert.match(page, /passed, 120 ms/);
    assertHas(page, '.mk.s-bad[title^="Singapore"]');
    assert.match(page, /no result yet/, 'fra-2 has no result for this check');
    assert.equal(
      (await get(`/map?check=00000000-0000-0000-0000-000000000000`)).statusCode,
      200,
      'an unknown check shows the default view',
    );
    assert.equal((await get('/map?check=junk')).statusCode, 200);
  });

  it('puts the location on the agents page and offers the city list', async () => {
    const page = (await get('/agents')).body;
    assert.match(page, /Frankfurt/, 'the row shows where the agent is');
    assertHas(page, 'datalist[id="cities"]');
    assertHas(
      page,
      'datalist[id="cities"] option[value="Frankfurt"][data-lat="50.11"][data-lon="8.68"]',
    );
    assert.equal(
      (page.match(/name="location"/g) ?? []).length,
      1,
      'one location field on the add form (each agent has its own in its details)',
    );
    assertLacks(
      page,
      'input[name="lat"], input[name="lon"], input[name="label"], input[name="city"]',
    );
    assert.match(page, /AWS eu-central-1|Frankfurt/);
    // the details open under the row: location, and the form to set it for those who may
    const id = /data-id="([0-9a-f-]{36})"/.exec(page)![1];
    const panel = (await get(`/agents/${id}/panel`)).body;
    assertHas(panel, 'dt', 'Location');
    assert.match(panel, /Set location/);
    assertHas(panel, 'input[name="location"][data-place]');
    assertLacks(
      panel,
      'input[name="lat"], input[name="lon"], input[name="label"], input[name="city"]',
    );
    const viewer = (await get(`/agents/${id}/panel`, basic('viewer', 'viewerpass1'))).body;
    assertHas(viewer, 'dt', 'Location');
    assert.doesNotMatch(viewer, /Set location/);
  });
});

describe('markers on the map', () => {
  const a = (o: Record<string, unknown>) => ({
    name: 'x',
    enabled: true,
    online: true,
    last_seen: new Date(),
    lat: 10,
    lon: 10,
    location_label: 'Here',
    ...o,
  });
  it('groups agents that stand together and gives the place the worst of their states', () => {
    const { placed, unplaced } = markers(
      [
        a({ name: 'a' }),
        a({
          name: 'b',
          lat: 10.04,
          lon: 10.03,
          online: false,
          last_seen: new Date(Date.now() - 600_000),
        }),
        a({ name: 'c', lat: 40, lon: 40, location_label: 'There' }),
        a({ name: 'd', lat: null, lon: null }),
      ],
      false,
    );
    assert.deepEqual(
      placed.map((m) => [m.place, m.items.length, m.state]),
      [
        ['Here', 2, 'bad'],
        ['There', 1, 'ok'],
      ],
    );
    assert.deepEqual(
      unplaced.map((u) => u.name),
      ['d'],
    );
    assert.deepEqual(
      placed.map((m) => m.id),
      ['p1', 'p2'],
    );
  });
  it('says what each agent is doing', () => {
    assert.deepEqual(agentState(a({ enabled: false }), false), { state: 'off', note: 'disabled' });
    const gone = (last_seen: Date | null) => {
      const s = agentState(a({ online: false, last_seen }), false);
      return [s.state, String(s.note).replace(/<[^>]+>/g, '')];
    };
    assert.deepEqual(gone(null), ['bad', 'offline, last seen never']);
    assert.deepEqual(gone(new Date(Date.now() - 600_000)), ['bad', 'offline, last seen 10m ago']);
    assert.deepEqual(agentState(a({}), false), { state: 'ok', note: 'online' });
    assert.deepEqual(agentState(a({ run_status: 'passed', run_ms: 80 }), true), {
      state: 'ok',
      note: 'passed, 80 ms',
    });
    assert.equal(
      agentState(a({ run_status: 'failed', run_error: 'x'.repeat(200) }), true).note,
      `failed: ${'x'.repeat(90)}`,
    );
    assert.deepEqual(agentState(a({}), true), { state: 'off', note: 'no result yet' });
    assert.deepEqual(agentState(a({ checks_total: 4, checks_failing: [] }), false), {
      state: 'ok',
      note: 'online, all 4 checks pass',
    });
    assert.deepEqual(
      agentState(a({ checks_total: 6, checks_failing: ['A', 'B', 'C', 'D'] }), false),
      { state: 'warn', note: '4 of 6 checks failing: A, B, C and 1 more' },
    );
    assert.equal(
      markers([a({ checks_total: 2, checks_failing: ['A'] }), a({ name: 'b' })], false).placed[0]
        .state,
      'warn',
      'a place with failing checks is marked, though its agents are online',
    );
    assert.equal(
      markers([a({ checks_failing: ['A'] }), a({ name: 'b', online: false })], false).placed[0]
        .state,
      'bad',
      'offline outranks failing checks',
    );
  });
});
