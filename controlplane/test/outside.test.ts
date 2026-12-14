import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hostOf, OutsideView, type Fetcher } from '../src/outside';
import { annotateOutside, type Incident } from '../src/insights';

// the shapes below are what RIPEstat answers (checked against its live responses)
const status = (o: Record<string, unknown>) => ({
  data: {
    first_seen: {},
    last_seen: {},
    origins: [],
    resource: '',
    visibility: {
      v4: { ris_peers_seeing: 0, total_ris_peers: 0 },
      v6: { ris_peers_seeing: 0, total_ris_peers: 0 },
    },
    ...o,
  },
});
const vis4 = (seeing: number, total: number, extra: Record<string, unknown> = {}) =>
  status({
    resource: '198.51.100.0/24',
    last_seen: { prefix: '198.51.100.0/24', origin: '64500', time: '2026-11-26T16:00:00' },
    origins: [{ origin: 64500 }],
    visibility: {
      v4: { ris_peers_seeing: seeing, total_ris_peers: total },
      v6: { ris_peers_seeing: 0, total_ris_peers: 0 },
    },
    ...extra,
  });
const NOW = Date.parse('2026-11-26T18:00:00Z');
const prefixes = (spec: [string, string][], latest = '2026-11-26T16:00:00') => ({
  data: {
    latest_time: latest,
    prefixes: spec.map(([prefix, end]) => ({
      prefix,
      timelines: [{ starttime: '2026-11-25T00:00:00', endtime: end }],
    })),
  },
});
const view = (routes: (url: string) => unknown, log: string[] = []) =>
  new OutsideView(
    true,
    (async (url) => {
      log.push(url);
      const r = routes(url);
      if (r instanceof Error) throw r;
      return r;
    }) as Fetcher,
    async (h) => (h === 'shop.example.com' ? '198.51.100.7' : null),
    () => NOW,
  );

describe('the outside view of an incident', () => {
  const started = new Date('2026-11-26T17:00:00Z');

  it('says routing looks normal when almost every route collector sees the destination', async () => {
    const c = (await view(() => vis4(209, 209)).assess(
      'https://shop.example.com/cart',
      null,
      started,
    ))!;
    assert.equal(c.verdict, 'inside');
    assert.equal(c.findings.length, 1);
    assert.match(
      c.findings[0].text,
      /209 of 209 route collectors \(100%\) see 198\.51\.100\.0\/24, announced by AS64500: its routing looks normal/,
    );
    assert.match(c.source, /RIPEstat/);
  });

  it('says the wider internet shows it too when few collectors see it, or when it was announced until recently and is gone', async () => {
    const few = (await view(() => vis4(80, 209)).assess('198.51.100.7', null, started))!;
    assert.equal(few.verdict, 'outside');
    assert.match(few.findings[0].text, /Only 80 of 209 route collectors \(38\.3%\)/);
    const gone = (await view(() =>
      vis4(0, 209, {
        last_seen: { prefix: '198.51.100.0/24', origin: '64500', time: '2026-11-26T08:00:00' },
      }),
    ).assess('198.51.100.7', null, started))!;
    assert.equal(gone.verdict, 'outside');
    assert.match(
      gone.findings[0].text,
      /No route collector sees .* now\. One was announced until 2026-11-26 08:00 UTC \(198\.51\.100\.0\/24, AS64500\)/,
    );
  });

  it('does not call an address that was never announced a withdrawal', async () => {
    const never = (await view(() =>
      vis4(0, 323, { last_seen: {}, origins: [], resource: '198.51.100.7' }),
    ).assess('198.51.100.7', null, started))!;
    assert.equal(never.verdict, 'unknown');
    assert.match(
      never.findings[0].text,
      /has ever seen an address range containing 198\.51\.100\.7: it is not a public address/,
    );
    const old = (await view(() =>
      vis4(0, 323, {
        last_seen: { prefix: '198.51.100.0/24', origin: '64500', time: '2026-01-02T00:00:00' },
      }),
    ).assess('198.51.100.7', null, started))!;
    assert.equal(old.verdict, 'unknown');
    assert.match(old.findings[0].text, /since 2026-01-02, long before this incident/);
  });

  it('is slightly cautious between 90 and 98 percent, and will not judge by a handful of collectors', async () => {
    const mid = (await view(() => vis4(195, 209)).assess('198.51.100.7', null, started))!;
    assert.equal(mid.verdict, 'unknown');
    assert.equal(mid.findings[0].tone, 'warn');
    const tiny = (await view(() => vis4(3, 5)).assess('198.51.100.7', null, started))!;
    assert.equal(tiny.verdict, 'unknown');
    assert.match(tiny.findings[0].text, /Only 5 route collectors report/);
  });

  it('reports ranges an upstream network stopped announcing since the day before the incident', async () => {
    const asn = { asn: 64510, org: 'Transit A' };
    const urls: string[] = [];
    const routes = (url: string) =>
      url.includes('announced-prefixes')
        ? prefixes([
            ['203.0.113.0/24', '2026-11-26T08:00:00'],
            ['198.51.100.0/24', '2026-11-26T08:00:00'],
            ['192.0.2.0/24', '2026-11-26T16:00:00'],
            ['10.8.0.0/16', '2026-11-26T16:00:00'],
          ])
        : vis4(209, 209);
    const c = (await view(routes, urls).assess('198.51.100.7', asn, started))!;
    assert.equal(
      c.verdict,
      'outside',
      'no collector problem with the destination, but the upstream withdrew half its ranges',
    );
    const w = c.findings.find((f) => /Transit A/.test(f.text))!;
    assert.equal(w.tone, 'bad');
    assert.match(w.text, /stopped announcing 2 of its 4 address ranges/);
    const asnCall = urls.find((u) => u.includes('announced-prefixes'))!;
    assert.match(
      asnCall,
      /resource=AS64510&starttime=2026-11-25T17:00:00/,
      'asks from a whole hour a day before the incident',
    );
    const gone = (await view((u) =>
      u.includes('announced-prefixes')
        ? prefixes(
            Array.from(
              { length: 10 },
              (_, i) =>
                [`203.0.${i}.0/24`, i < 4 ? '2026-11-26T08:00:00' : '2026-11-26T16:00:00'] as [
                  string,
                  string,
                ],
            ),
          )
        : vis4(209, 209),
    ).assess('198.51.100.7', asn, started))!;
    assert.equal(gone.findings.find((f) => /Transit A/.test(f.text))!.tone, 'bad');
    assert.equal(gone.verdict, 'outside');
    const few = (await view((u) =>
      u.includes('announced-prefixes')
        ? prefixes(
            Array.from(
              { length: 40 },
              (_, i) =>
                [`203.0.${i}.0/24`, i < 3 ? '2026-11-26T08:00:00' : '2026-11-26T16:00:00'] as [
                  string,
                  string,
                ],
            ),
          )
        : vis4(209, 209),
    ).assess('198.51.100.7', asn, started))!;
    assert.equal(
      few.findings.find((f) => /Transit A/.test(f.text))!.tone,
      'ok',
      'three of forty is churn, not a withdrawal',
    );
    assert.equal(few.verdict, 'inside');
  });

  it('keeps going when a lookup fails, and says what it could not do', async () => {
    const down = view((u) =>
      u.includes('announced-prefixes') ? new Error('HTTP 503') : new Error('socket hang up'),
    );
    const c = (await down.assess('shop.example.com', { asn: 64510, org: null }, started))!;
    assert.equal(c.verdict, 'unknown');
    assert.ok(c.findings.every((f) => f.tone === 'warn'));
    assert.match(
      c.findings.map((f) => f.text).join(' '),
      /No usable routing data came back for 198\.51\.100\.7.*AS64510/,
    );
    const unresolved = (await view(() => vis4(1, 1)).assess('nowhere.example.com', null, started))!;
    assert.match(unresolved.findings[0].text, /nowhere\.example\.com could not be resolved/);
    const junk = (await view(() => ({ nonsense: true })).assess('198.51.100.7', null, started))!;
    assert.match(junk.findings[0].text, /No usable routing data/);
  });

  it('asks once for the same thing within a few minutes, and again after', async () => {
    let t = NOW;
    const urls: string[] = [];
    const v = new OutsideView(
      true,
      (async (u) => {
        urls.push(u);
        return vis4(209, 209);
      }) as Fetcher,
      async () => null,
      () => t,
    );
    await Promise.all([
      v.assess('198.51.100.7', null, started),
      v.assess('198.51.100.7', null, started),
    ]);
    await v.assess('198.51.100.7', null, started);
    assert.equal(urls.length, 1);
    t += 6 * 60_000;
    await v.assess('198.51.100.7', null, started);
    assert.equal(urls.length, 2);
  });

  it('does nothing when it is off, for a private address, or for something that is not a host', async () => {
    const urls: string[] = [];
    const off = new OutsideView(false, (async (u) => {
      urls.push(u);
      return {};
    }) as Fetcher);
    assert.equal(await off.assess('198.51.100.7', { asn: 1, org: null }, started), null);
    assert.equal(urls.length, 0);
    const priv = (await view(() => {
      throw new Error('must not be called');
    }).assess('10.1.2.3', null, started))!;
    assert.match(priv.findings[0].text, /private network/);
    assert.equal(priv.verdict, 'unknown');
    assert.equal(await view(() => vis4(1, 1)).assess('', null, started), null);
  });

  it('reads the host out of any kind of check target', () => {
    for (const [t, h] of [
      ['https://shop.example.com/a?b=1', 'shop.example.com'],
      ['shop.example.com:443', 'shop.example.com'],
      ['shop.example.com', 'shop.example.com'],
      ['198.51.100.7', '198.51.100.7'],
      ['198.51.100.7:5432', '198.51.100.7'],
      ['[2001:db8::1]:443', '2001:db8::1'],
      ['http://[2001:db8::1]/x', '2001:db8::1'],
      ['203.0.113.0/24', '203.0.113.0'],
      ['ws://x.example.com:8080/s', 'x.example.com'],
    ] as [string, string][])
      assert.equal(hostOf(t), h, t);
    for (const bad of ['', '   ', 'not a host!', '://x']) assert.equal(hostOf(bad), null, bad);
  });
});

describe('annotating incidents', () => {
  const inc = (o: Partial<Incident>): Incident => ({
    kind: 'service',
    start: new Date(NOW - 3600_000),
    end: null,
    agents: [],
    sites: [],
    total: 3,
    scope: 'some sites',
    suspect: null,
    failedRuns: 2,
    summary: '',
    target: 'https://shop.example.com/',
    ...o,
  });
  const v = () =>
    view((u) =>
      u.includes('announced-prefixes')
        ? prefixes([['203.0.113.0/24', '2026-11-26T16:00:00']])
        : vis4(209, 209),
    );

  it('annotates ongoing and recent service incidents, using the upstream network when there is one, and leaves the rest', async () => {
    const urls: string[] = [];
    const o = view(
      (u) =>
        u.includes('announced-prefixes')
          ? prefixes([['203.0.113.0/24', '2026-11-26T16:00:00']])
          : vis4(209, 209),
      urls,
    );
    const list = [
      inc({
        upstream: {
          asn: 64510,
          org: 'Transit A',
          kind: 'transit',
          confidence: 'likely',
          failingOn: 2,
          failing: 2,
          healthyOn: 0,
          healthy: 2,
          summary: '',
        },
      }),
      inc({ end: new Date(NOW - 3 * 86_400_000), start: new Date(NOW - 4 * 86_400_000) }),
      inc({ target: 'not a host!' }),
      inc({ kind: 'isp', target: undefined }),
    ];
    await annotateOutside(list, o);
    assert.ok(list[0].outside);
    assert.ok(list[0].outside!.findings.some((f) => /Transit A/.test(f.text)));
    assert.equal(list[1].outside, undefined, 'resolved three days ago');
    assert.equal(list[2].outside, undefined);
    assert.equal(list[3].outside, undefined);
    const off = [inc({})];
    await annotateOutside(off, new OutsideView(false));
    assert.equal(off[0].outside, undefined);
    void v;
  });

  it('does not wait longer than its budget for a slow service', async () => {
    const slow = new OutsideView(
      true,
      (() => new Promise(() => undefined)) as unknown as Fetcher,
      async () => '198.51.100.7',
    );
    const list = [inc({})];
    const t0 = Date.now();
    await annotateOutside(list, slow, 150);
    assert.ok(Date.now() - t0 < 1500, 'returned at its budget');
    assert.equal(list[0].outside, undefined);
  });
});

import { ADMIN, addCheckVia, makeApp } from './helpers';

describe('the incidents page with the outside view', () => {
  const seed = async (ctx: Awaited<ReturnType<typeof makeApp>>) => {
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com/' });
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    const check = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'shop'`)).rows[0].id;
    let n = 7000;
    for (const a of ['north', 'south']) {
      const id = (
        await ctx.db.query(
          `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1,$1,$2,$3) RETURNING id`,
          [a, `h-${a}`, org],
        )
      ).rows[0].id;
      for (let i = 0; i < 4; i++)
        await ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status) VALUES ($1,$1,now() - make_interval(mins => $2),$3,$4,$5,$6,$6,'x','failed')`,
          [`job-${n++}`, 30 - i * 5, check, org, id, a],
        );
    }
  };

  it('shows what the public routing data says on an ongoing incident', async () => {
    const outside = view((u) => (u.includes('routing-status') ? vis4(40, 209) : prefixes([])));
    const ctx = await makeApp({ outsideData: 'ripestat' }, undefined, undefined, { outside });
    try {
      await seed(ctx);
      const page = (await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN })).body;
      assert.match(page, /Seen from outside/);
      assert.match(page, /the wider internet shows it too/);
      assert.match(page, /Only 40 of 209 route collectors \(19\.1%\) see 198\.51\.100\.0\/24/);
      assert.match(page, /RIPEstat \(RIPE NCC route collectors\)/);
      assert.match(page, /Routing only/);
      assert.doesNotMatch(page, /OUTSIDE_DATA=ripestat/, 'the hint is for when it is off');
    } finally {
      await ctx.close();
    }
  });

  it('is absent, with a note on how to turn it on, when it is off', async () => {
    const ctx = await makeApp();
    try {
      await seed(ctx);
      const page = (await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN })).body;
      assert.doesNotMatch(page, /Seen from outside/);
      assert.match(page, /OUTSIDE_DATA=ripestat/);
      assert.match(page, /off by default/);
      assert.match(page, /Why we think so/, 'the incident itself is still there');
    } finally {
      await ctx.close();
    }
  });

  it('still shows the page when the service is down', async () => {
    const outside = view(() => new Error('connect ETIMEDOUT'));
    const ctx = await makeApp({ outsideData: 'ripestat' }, undefined, undefined, { outside });
    try {
      await seed(ctx);
      const res = await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN });
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /No usable routing data came back/);
      assert.match(res.body, /inconclusive/);
    } finally {
      await ctx.close();
    }
  });
});
