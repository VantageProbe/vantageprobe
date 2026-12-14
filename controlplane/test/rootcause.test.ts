import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { explain, gatherSignals, incidentHref, type Signals } from '../src/rootcause';
import { networkIncidents } from '../src/insights';
import { sha256 } from '../src/auth';

const T0 = new Date('2026-03-01T09:00:00Z');
const base = (o: Partial<Signals>): Signals => ({
  check: 'Checkout',
  checkId: '00000000-0000-0000-0000-000000000001',
  start: T0,
  end: null,
  scope: 'everywhere',
  sites: ['Dallas', 'Paris', 'Tokyo'],
  healthySites: [],
  failedRuns: 30,
  kinds: [],
  captures: [],
  changes: [],
  edits: [],
  routeChanges: [],
  siteWide: [],
  devices: null,
  firstFailures: [],
  ...o,
});

describe('why an incident happened: the rules', () => {
  it('blames the service when every site fails and the application answered wrongly, backed by devices', () => {
    const w = explain(
      base({
        kinds: [
          { kind: 'Unexpected status', n: 28 },
          { kind: 'Timed out', n: 2 },
        ],
        devices: { failing: 9, total: 12, isps: [] },
      }),
    );
    assert.equal(w.causes[0].id, 'service');
    assert.equal(w.confidence, 'strong');
    assert.match(w.headline, /^Almost certainly Checkout itself/);
    assert.ok(w.causes[0].for.length >= 3);
  });
  it('puts a deploy shortly before the start beside the service, and says how long before', () => {
    const w = explain(
      base({
        kinds: [{ kind: 'Unexpected status', n: 30 }],
        changes: [
          { at: new Date(T0.getTime() - 4 * 60_000), kind: 'deploy', title: 'checkout v42' },
        ],
      }),
    );
    const change = w.causes.find((c) => c.id === 'change')!;
    assert.match(
      change.for[0].text,
      /Deploy "checkout v42" was recorded 4 minutes before it started/,
    );
    assert.ok(w.timeline.some((t) => /deploy: checkout v42/.test(t.text)));
    assert.match(w.headline, /Deploy "checkout v42" was recorded 4 minutes before it started\.$/);
  });
  it('a BGP origin change is a routing cause, not the application', () => {
    const w = explain(base({ kinds: [{ kind: 'Route origin changed', n: 30 }] }));
    assert.equal(w.causes[0].id, 'routing');
    assert.equal(w.confidence, 'likely');
    assert.ok(w.causes.find((c) => c.id === 'service')!.against.length);
    assert.match(w.headline, /^Most likely a change in who announces the prefix/);
  });
  it('devices on one provider do not point at that provider when the service fails everywhere', () => {
    const w = explain(
      base({
        kinds: [{ kind: 'Unexpected status', n: 30 }],
        devices: { failing: 4, total: 4, isps: [{ isp: 'Comcast', failing: 4, total: 4 }] },
      }),
    );
    assert.ok(!w.causes.some((c) => c.id === 'provider'));
  });
  it('blames the path when only some sites fail, their route changed and they time out', () => {
    const w = explain(
      base({
        scope: 'some sites',
        sites: ['Dallas', 'Paris'],
        healthySites: ['Tokyo', 'Sydney'],
        kinds: [{ kind: 'Timed out (connect)', n: 30 }],
        routeChanges: [
          { site: 'Dallas', at: T0, from: 'AS7018>AS3356>AS64500', to: 'AS7018>AS1299>AS64500' },
        ],
        captures: [
          {
            verdict:
              '3 connection attempt(s) to 203.0.113.9 were sent (2 of them repeated) and nothing answered: …',
            n: 4,
          },
        ],
      }),
    );
    assert.equal(w.causes[0].id, 'path');
    assert.equal(w.confidence, 'strong');
    const service = w.causes.find((c) => c.id === 'service');
    assert.ok(
      !service || service.against.length,
      'the service has evidence against it: other sites reach it',
    );
    assert.ok(w.causes[0].for.some((e) => /AS3356 → AS64500 became AS7018 → AS1299/.test(e.text)));
  });
  it('blames the site when one site fails everything, and turns to the path when its other checks are fine', () => {
    const down = explain(
      base({
        scope: 'one site',
        sites: ['Dallas'],
        healthySites: ['Paris', 'Tokyo'],
        kinds: [{ kind: 'Timed out', n: 10 }],
        siteWide: [{ site: 'Dallas', failing: 7, total: 8 }],
      }),
    );
    assert.equal(down.causes[0].id, 'site');
    const fine = explain(
      base({
        scope: 'one site',
        sites: ['Dallas'],
        healthySites: ['Paris', 'Tokyo'],
        kinds: [{ kind: 'Timed out', n: 10 }],
        siteWide: [{ site: 'Dallas', failing: 0, total: 8 }],
      }),
    );
    assert.notEqual(fine.causes[0].id, 'site');
    assert.equal(fine.causes[0].id, 'path');
  });
  it('names DNS and TLS from what the runs say, and a provider from the devices on it', () => {
    assert.ok(
      explain(base({ kinds: [{ kind: 'Unknown host', n: 30 }] })).causes.some(
        (c) => c.id === 'dns',
      ),
    );
    assert.ok(
      explain(base({ kinds: [{ kind: 'TLS or certificate problem', n: 30 }] })).causes.some(
        (c) => c.id === 'tls',
      ),
    );
    const p = explain(
      base({
        scope: 'some sites',
        sites: ['Dallas'],
        healthySites: ['Paris'],
        devices: {
          failing: 6,
          total: 10,
          isps: [
            { isp: 'Comcast', failing: 6, total: 6 },
            { isp: 'Verizon', failing: 0, total: 4 },
          ],
        },
      }),
    ).causes.find((c) => c.id === 'provider')!;
    assert.match(p.for.map((e) => e.text).join(' '), /6 of 6 devices on Comcast/);
  });
  it('a check edited just before is a change that may be the cause itself', () => {
    const w = explain(
      base({
        kinds: [{ kind: 'A check did not pass', n: 30 }],
        edits: [
          {
            at: T0,
            version: 7,
            cause: 'edited',
            fields: ['config.expect_text'],
            by: 'ana@example.com',
          },
        ],
      }),
    );
    assert.match(
      w.causes.find((c) => c.id === 'change')!.for[0].text,
      /edited by ana@example.com as it started \(config.expect_text\)/,
    );
  });
  it('says it cannot tell when nothing points anywhere', () => {
    const w = explain(
      base({
        scope: 'everywhere',
        sites: ['Dallas'],
        kinds: [{ kind: 'Other', n: 3 }],
        failedRuns: 3,
      }),
    );
    assert.equal(w.confidence, 'unclear');
    assert.match(w.headline, /Not enough evidence/);
  });
  it('a cause with evidence against it never ranks above one without', () => {
    const w = explain(
      base({
        scope: 'some sites',
        sites: ['Dallas'],
        healthySites: ['Paris', 'Tokyo'],
        kinds: [{ kind: 'Unexpected status', n: 30 }],
        devices: { failing: 5, total: 6, isps: [] },
      }),
    );
    const firstAgainst = w.causes.findIndex((c) => c.against.length);
    const lastClean = w.causes.map((c) => !c.against.length).lastIndexOf(true);
    assert.ok(firstAgainst === -1 || lastClean < firstAgainst);
  });
});

describe('why an incident happened: from the database to the page', () => {
  let ctx: TestCtx;
  let org: string;
  let check: string;
  const agents: Record<string, string> = {};
  const mins = (m: number) => new Date(Date.now() - m * 60_000);
  let n = 1;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      target: 'https://shop.example.com/',
    });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    check = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    for (const name of ['dallas', 'paris', 'tokyo'])
      agents[name] = (
        await ctx.db.query(
          `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1,$1,$2,$3) RETURNING id`,
          [name, `h-${name}`, org],
        )
      ).rows[0].id;
    // every site: passing, then failing with an HTTP 503 from 40 minutes ago until now
    for (const a of Object.keys(agents))
      for (let m = 90; m >= 0; m -= 5) {
        const failed = m <= 40;
        await ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, error) VALUES ($1,$1,$2,$3,$4,$5,$6,$6,'x',$7,$8)`,
          [
            `rc-${n++}`,
            mins(m),
            check,
            org,
            agents[a],
            a,
            failed ? 'failed' : 'passed',
            failed ? 'unexpected status 503' : null,
          ],
        );
      }
    await ctx.db.query(
      `INSERT INTO change_events (org_id, ts, kind, title, created_by) VALUES ($1, $2, 'deploy', 'shop v42', 'ci')`,
      [org, mins(45)],
    );
    // two people's devices test the same host and fail too
    const t = (
      await ctx.db.query(
        `INSERT INTO endpoint_tests (org_id, name, type, target) VALUES ($1, 'Shop', 'http', 'https://shop.example.com/cart') RETURNING id`,
        [org],
      )
    ).rows[0].id;
    for (const d of ['d1', 'd2']) {
      const e = (
        await ctx.db.query(
          `INSERT INTO endpoints (org_id, hostname, token_hash) VALUES ($1, $2, $3) RETURNING id`,
          [org, d, `t-${d}`],
        )
      ).rows[0].id;
      await ctx.db.query(
        `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, isp) VALUES ($1, $2, $3, $4, 'failed', 'Comcast')`,
        [e, t, org, mins(10)],
      );
    }
  });
  after(async () => {
    await ctx.close();
  });
  it('gathers the failures, the deploy and the devices, and names the service with strong evidence', async () => {
    const inc = (await networkIncidents(ctx.db, org, 6)).find((i) => i.checkId === check)!;
    assert.ok(inc, 'the incident is found');
    const s = await gatherSignals(ctx.db, org, inc);
    assert.equal(s.failedRuns, 27);
    assert.deepEqual(s.kinds, [{ kind: 'Unexpected status', n: 27 }]);
    assert.equal(s.changes[0].title, 'shop v42');
    assert.deepEqual(s.devices && { failing: s.devices.failing, total: s.devices.total }, {
      failing: 2,
      total: 2,
    });
    const w = explain(s);
    assert.equal(w.causes[0].id, 'service');
    assert.equal(w.confidence, 'strong');
  });
  it('shows the verdict on the Incidents page and the reasoning on the incident page', async () => {
    const list = (await ctx.app.inject({ url: '/insights', headers: ADMIN })).body;
    assert.match(list, /Strong evidence/);
    const inc = (await networkIncidents(ctx.db, org, 6)).find((i) => i.checkId === check)!;
    const href = incidentHref(inc);
    assert.ok(
      list.includes(href.replace(/&/g, '&amp;')) || list.includes(href),
      'the card links to the incident',
    );
    const page = await ctx.app.inject({ url: href, headers: ADMIN });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /What could explain it/);
    assert.match(page.body, /shop v42/);
    assert.match(page.body, /2 of 2 people&#39;s devices|2 of 2 people's devices/);
    assert.match(page.body, /Timeline/);
    const bad = await ctx.app.inject({
      url: '/insights/incident?check=nope&start=x',
      headers: ADMIN,
    });
    assert.equal(bad.statusCode, 400);
    const gone = await ctx.app.inject({
      url: `/insights/incident?check=${check}&start=2020-01-01T00:00:00Z`,
      headers: ADMIN,
    });
    assert.equal(gone.statusCode, 404);
  });
  it('gives the incidents and their causes to an API token', async () => {
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'why', $2, 'viewer', 'test')`,
      [org, sha256('cs_why')],
    );
    const r = await ctx.app.inject({
      url: '/api/v1/org/incidents?hours=6',
      headers: { authorization: 'Bearer cs_why' },
    });
    assert.equal(r.statusCode, 200);
    const inc = r.json().incidents.find((i: { check_id: string }) => i.check_id === check);
    assert.equal(inc.ongoing, true);
    assert.equal(inc.why.confidence, 'strong');
    assert.equal(inc.why.causes[0].cause, 'service');
    assert.ok(inc.why.causes[0].for.length >= 3);
    assert.match(inc.link, /\/insights\/incident\?check=/);
  });
});
