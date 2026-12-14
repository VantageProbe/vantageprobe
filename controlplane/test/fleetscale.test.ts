import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { assertHas, assertLacks, select } from './dom';

// The overview and the agents page stay usable when the number of locations is far past what fits on a screen.
describe('a team with many locations', () => {
  let ctx: TestCtx;
  let org: string;
  let check: string;
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });

  before(async () => {
    ctx = await makeApp();
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    check = (
      await q(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('wide','Wide','http','https://x.test',60,$1) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    for (let i = 0; i < 40; i++) {
      const id = (
        await q(
          `INSERT INTO agents (name, site, token_hash, org_id, last_seen) VALUES ($1,$2,$3,$4, now()) RETURNING id`,
          [`loc-${String(i).padStart(2, '0')}`, `Site ${i % 8}`, sha256(`w${i}`), org],
        )
      ).rows[0].id;
      await q(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms) VALUES ($1,$1, now(), $2,$3,$4,$5,'s','t',$6,100)`,
        [
          `w-${i}`,
          check,
          org,
          id,
          `loc-${String(i).padStart(2, '0')}`,
          i % 10 === 0 ? 'failed' : 'passed',
        ],
      );
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('summarises each check as locations passing instead of a column for every agent', async () => {
    const page = (await get('/')).body;
    assertHas(page, 'th', 'Locations');
    assertLacks(page, 'th.n', 'loc-', 'no column per agent');
    assert.match(page, /36 of 40 passing/);
    assert.match(
      page,
      /loc-00, loc-10, loc-20 and 1 more/,
      'the first failing locations are named',
    );
  });

  it('lists agents as cards that can be filtered, with the controls inside the card', async () => {
    const page = (await get('/agents')).body;
    assert.match(page, /data-fleet/);
    assert.equal((page.match(/class="fr /g) ?? []).length, 41, 'the 40 added and the built-in one');
    assertHas(page, 'a[href="/agents?f=online"]', /Online\s*4[01]/);
    assert.doesNotMatch(
      page,
      /Edit name and group/,
      'the forms are not in the page: each row fetches its own',
    );
    assert.ok(page.length < 120_000, `the page for 41 agents is ${page.length} bytes`);
    const id = /data-id="([0-9a-f-]{36})"/.exec(page)![1];
    assert.match((await get(`/agents/${id}/panel`)).body, /Edit name and group/);
    assertHas(page, '[aria-label="Agents"]', undefined, 'the three fleet views link to each other');
  });

  it('names the agents of a group when choosing where a check runs', async () => {
    const page = (await get('/checks/new')).body;
    assertHas(
      page,
      '.sitelist [data-site="Site 0"]',
      /5 of 5 agents online.*loc-00, loc-08, loc-16, loc-24, loc-32/,
    );
    assertHas(page, '.sitelist select option[value="one"]', /One agent per run/);
  });

  it('keeps pages under Settings highlighted in the menu, with the Settings tabs as the way back', async () => {
    const page = (await get('/settings/roles')).body;
    assertHas(page, 'a[href="/settings"].on[aria-current="true"]');
    assertHas(page, 'nav[aria-label="Settings"] a.on[aria-current="page"][href="/settings/roles"]');
    assertHas(page, 'nav[aria-label="Settings"] a[href="/settings?tab=people"]');
  });

  it('pages the check list and keeps the overview to the checks that need a look', async () => {
    for (let i = 0; i < 130; i++) {
      await q(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ($1,$2,'http','https://x.test',60,$3)`,
        [`bulk-${i}`, `Bulk ${String(i).padStart(3, '0')}`, org],
      );
    }
    const first = (await get('/checks')).body;
    assert.equal((first.match(/<div class="item"[ >]/g) ?? []).length, 100, 'a page of 100');
    assert.match(first, /1–100 of 131/);
    assertHas(first, '[rel="next"]');
    const second = (await get('/checks?page=2')).body;
    assert.equal((second.match(/<div class="item"[ >]/g) ?? []).length, 31);
    assertHas(second, '[rel="prev"]');
    assertLacks(second, '[rel="next"]');
    assert.match(
      (await get('/checks?q=Bulk%20129')).body,
      /Bulk 129/,
      'search reaches checks beyond the first page',
    );
    assert.equal(
      (await get('/checks?page=999')).statusCode,
      200,
      'a page past the end shows the last one',
    );
    const overview = (await get('/')).body;
    assert.match(overview, /Showing 100 of 131 checks, those that need a look first/);
    assert.equal((await get('/dashboards')).statusCode, 200);
  });

  it('pages, searches and orders the agent list on the server, over the whole fleet', async () => {
    // 41 agents exist: 40 online and the built-in one. Add 160 that have not been heard from for an hour.
    for (let i = 0; i < 160; i++) {
      await q(
        `INSERT INTO agents (name, site, token_hash, org_id, last_seen, version) VALUES ($1,$2,$3,$4, now() - interval '1 hour', $5)`,
        [
          `quiet-${String(i).padStart(3, '0')}`,
          `Edge ${i % 5}`,
          sha256(`q${i}`),
          org,
          `1.${i % 12}.0`,
        ],
      );
    }
    const rows = (html: string) => select(html, '.fr');
    const names = (html: string) => select(html, '.fr .nm').map((f) => f.text);

    const first = (await get('/agents')).body;
    assert.equal(rows(first).length, 100, 'a page of 100');
    assert.match(first, /1–100 of 201/);
    assertHas(first, '[rel="next"][href="/agents?page=2"]');
    assertLacks(first, '[rel="prev"]');
    const offlineFirst = select(first, '.fr').map((r) => /offline/.test(r.text));
    assert.equal(
      offlineFirst.indexOf(false) === -1 ||
        !offlineFirst.slice(offlineFirst.indexOf(false)).includes(true),
      true,
      'agents that need a look come before the ones that are well',
    );

    const last = (await get('/agents?page=3')).body;
    assert.equal(rows(last).length, 1);
    assertHas(last, '[rel="prev"][href="/agents?page=2"]');
    assertLacks(last, '[rel="next"]');
    assert.equal(
      rows((await get('/agents?page=999')).body).length,
      1,
      'a page past the end shows the last one',
    );
    assert.equal(rows((await get('/agents?page=-3')).body).length, 100, 'nonsense shows the first');

    assert.deepEqual(
      names((await get('/agents?q=quiet-119')).body),
      ['quiet-119'],
      'search reaches every page',
    );
    const edge = (await get('/agents?q=edge%203')).body;
    assert.equal(rows(edge).length, 32, 'the site is searched too');
    assertHas(edge, 'input[type="search"][name="q"]');

    const offline = (await get('/agents?f=offline')).body;
    assertHas(offline, 'a[aria-current="true"]', /Offline\s*161/);
    assertHas(
      offline,
      '[rel="next"][href="/agents?f=offline&page=2"]',
      undefined,
      'the state is kept on the next page',
    );
    assert.equal(rows(offline).length, 100);
    const narrowed = (await get('/agents?f=offline&q=quiet&sort=name&dir=desc')).body;
    assertHas(narrowed, '[rel="next"][href="/agents?f=offline&q=quiet&sort=name&dir=desc&page=2"]');

    const byName = names((await get('/agents?sort=name')).body);
    assert.deepEqual(
      byName,
      [...byName].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    );
    const byNameDesc = names((await get('/agents?sort=name&dir=desc')).body);
    assert.equal(byNameDesc[0], 'quiet-159');
    const sorted = (await get('/agents?sort=name')).body;
    assertHas(
      sorted,
      '.fleet-sort a[aria-current="true"][href="/agents?sort=name&dir=desc"]',
      'Name',
    );
    assertHas(sorted, '.fleet-sort a[href="/agents?sort=seen"]', 'Last seen');
    const seen = names((await get('/agents?sort=seen')).body);
    assert.ok(
      seen.slice(0, 100).every((n) => !n.startsWith('loc-')),
      'the agents longest unheard from come first: a hundred of them before any that reported just now',
    );
    const recent = names((await get('/agents?sort=seen&dir=asc')).body);
    assert.ok(
      recent[0].startsWith('loc-'),
      'turned round, the agents heard from most recently come first',
    );

    for (const bad of [
      'f=nope',
      'sort=;drop%20table',
      'dir=up',
      'page=1e9',
      'q=%00',
      'f[]=x',
      'q=a&q=b',
    ]) {
      assert.equal((await get(`/agents?${bad}`)).statusCode, 200, bad);
    }
    const hostile = (await get('/agents?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E')).body;
    assertLacks(hostile, 'script', /alert/);
    assertHas(
      hostile,
      'input[name="q"][value="<script>alert(1)</script>"]',
      undefined,
      'shown as text, in the box',
    );
    assertHas(hostile, '.empty', /No agent matches/);
    assertHas(hostile, '.empty a[href="/agents"]', /Show all 201 agents/);

    const panel = /data-id="([0-9a-f-]{36})"/.exec(first)![1];
    assert.match((await get(`/agents/${panel}/panel`)).body, /Edit name and group/);
  });
});
