import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import {
  cleanMessage,
  cleanPath,
  MAX_PAGES_PER_SITE,
  originAllowed,
  parseBeacon,
  parseOrigins,
} from '../src/rum';
import { retentionTick } from '../src/scheduler';

describe('real-user reports: what is accepted', () => {
  it('reduces a page to a path with no identifiers', () => {
    assert.equal(cleanPath('/checkout'), '/checkout');
    assert.equal(cleanPath('/orders/12345/items/9'), '/orders/:id/items/:id');
    assert.equal(cleanPath('/u/3f2b8c1e-9d7a-4c1e-8f00-1a2b3c4d5e6f/profile'), '/u/:id/profile');
    assert.equal(cleanPath('/files/9f86d081884c7d659a2feaa0c55ad015'), '/files/:id');
    assert.equal(cleanPath('/search?q=secret&user=me#top'), '/search');
    assert.equal(cleanPath('https://shop.example.com/cart?x=1'), '/cart');
    assert.equal(cleanPath('/'), '/');
    assert.equal(cleanPath('/a/b/c/d/e/f/g/h/i/j'), '/a/b/c/d/e/f/g/h');
    for (const bad of [
      undefined,
      null,
      42,
      '',
      'not a path',
      '/' + 'z'.repeat(200),
      '/<script>',
      '/a b',
      'javascript:alert(1)',
      '/'.padEnd(2500, 'a'),
    ])
      assert.equal(cleanPath(bad), null, String(bad));
  });

  it('keeps bounded numbers and drops the rest', () => {
    const b = parseBeacon({
      u: '/p',
      lcp: 2400.6,
      fcp: 900,
      ttfb: 120,
      inp: 180,
      cls: 0.12345678,
      nav: 'reload',
      d: 'mobile',
      c: '4g',
    })!;
    assert.deepEqual(b, {
      page: '/p',
      device: 'mobile',
      nav: 'reload',
      conn: '4g',
      lcp_ms: 2401,
      fcp_ms: 900,
      ttfb_ms: 120,
      inp_ms: 180,
      cls: 0.1235,
      load_ms: null,
      browser: 'Other',
      os: 'Other',
      errors: 0,
      messages: [],
    });
    const odd = parseBeacon({
      u: '/p',
      lcp: -5,
      fcp: 'fast',
      ttfb: 1e9,
      inp: NaN,
      cls: 99,
      nav: 'teleport',
      d: 'toaster',
      c: 'wifi',
    });
    assert.equal(odd, null, 'no usable number at all');
    const some = parseBeacon({ u: '/p', lcp: -5, fcp: 800, d: 'toaster', nav: 'x' })!;
    assert.deepEqual(
      [some.lcp_ms, some.fcp_ms, some.device, some.nav, some.conn],
      [null, 800, 'desktop', null, null],
    );
    for (const bad of [null, undefined, 'x', [], 5, {}, { lcp: 1000 }, { u: '/p' }])
      assert.equal(parseBeacon(bad), null, JSON.stringify(bad));
  });

  it('keeps only the family of browser and system, a load time and clean error messages', () => {
    const b = parseBeacon({
      u: '/p',
      lcp: 1000,
      ld: 1800.4,
      br: 'Chrome',
      os: 'Windows',
      ec: 2,
      e: [
        'TypeError: x is undefined',
        'Failed for jo@example.com at /api?token=abc123',
        'TypeError: x is undefined',
        'order 99887766 not found',
        'a fourth is dropped',
      ],
    })!;
    assert.deepEqual([b.load_ms, b.browser, b.os, b.errors], [1800, 'Chrome', 'Windows', 2]);
    assert.deepEqual(b.messages, ['TypeError: x is undefined', 'Failed for :email at /api']);
    const odd = parseBeacon({ u: '/p', lcp: 5, br: 'Mozilla/5.0 (X11) secret', os: 'Plan 9' })!;
    assert.deepEqual(
      [odd.browser, odd.os],
      ['Other', 'Other'],
      'a user agent string is never kept',
    );
    assert.equal(cleanMessage('x'), null);
    assert.equal(cleanMessage(12), null);
    assert.equal(cleanMessage('id 8f3a9c1e2b7d4a6f failed')?.includes('8f3a9c1e2b7d'), false);
    assert.ok(parseBeacon({ u: '/p', ec: 3 }), 'a visit that only hit errors still counts');
  });

  it('matches the hosts a site allows, not look-alikes', () => {
    const p = ['shop.example.com', 'app.example.com:8443', '*.cdn.example.com'];
    assert.ok(originAllowed('https://shop.example.com', p));
    assert.ok(originAllowed('http://shop.example.com', p), 'the scheme is not part of the host');
    assert.ok(originAllowed('https://SHOP.example.com', p));
    assert.ok(originAllowed('https://app.example.com:8443', p));
    assert.ok(
      originAllowed('https://a.cdn.example.com', p) &&
        originAllowed('https://a.b.cdn.example.com', p),
    );
    for (const no of [
      'https://app.example.com',
      'https://app.example.com:9000',
      'https://cdn.example.com',
      'https://shop.example.com.evil.test',
      'https://evilshop.example.com',
      'https://xcdn.example.com',
      'null',
      'not a url',
      '',
      undefined,
    ])
      assert.ok(!originAllowed(no, p), String(no));
    assert.ok(
      originAllowed('https://shop.example.com:443', ['shop.example.com']),
      'the default port is the same host',
    );
  });

  it('turns what an administrator typed into host patterns, and says what is wrong', () => {
    assert.deepEqual(
      parseOrigins(
        'https://Shop.example.com/\nshop.example.com, *.cdn.example.com\napp.example.com:8443',
      ),
      ['shop.example.com', '*.cdn.example.com', 'app.example.com:8443'],
    );
    for (const bad of [
      '',
      '   ',
      'not a host!',
      '*.com:8080',
      '*.localhost',
      'a'.repeat(300) + '.com',
      'ex ample.com',
    ])
      assert.throws(() => parseOrigins(bad), Error, bad);
    assert.throws(
      () => parseOrigins(Array.from({ length: 21 }, (_, i) => `h${i}.example.com`).join('\n')),
      /At most 20/,
    );
  });
});

describe('real-user reports: the endpoint', () => {
  let ctx: TestCtx;
  let key = '';
  let siteId = '';
  let org = '';
  const ORIGIN = 'https://shop.example.com';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const post = (
    body: unknown,
    headers: Record<string, string> = { origin: ORIGIN, 'content-type': 'text/plain' },
  ) =>
    ctx.app.inject({
      method: 'POST',
      url: '/rum/v1',
      headers,
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  // Reports are written by a timer every second: wait until two reads a flush apart agree (a loaded machine can
  // need more than one tick), at most ten seconds.
  const rows = async () => {
    let last = -1;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 1100));
      const n = (await q('SELECT count(*)::int AS n FROM rum_views')).rows[0].n;
      if (n === last) break;
      last = n;
    }
    return (await q('SELECT * FROM rum_views ORDER BY ts')).rows;
  };
  const beacon = (o: Record<string, unknown> = {}) => ({
    k: key,
    u: '/checkout',
    lcp: 2100,
    fcp: 800,
    ttfb: 150,
    inp: 120,
    cls: 0.02,
    nav: 'navigate',
    d: 'desktop',
    c: '4g',
    ...o,
  });

  before(async () => {
    ctx = await makeApp({ rumRatePerMin: 400 });
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    key = 'k-' + 'a'.repeat(20);
    const s = await q(
      `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Shop', $2, ARRAY['shop.example.com']) RETURNING id`,
      [org, key],
    );
    siteId = s.rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('stores a report from an allowed origin, with nothing that identifies the visitor', async () => {
    const r = await post(beacon({ u: '/orders/8812/track?token=abc#x' }));
    assert.equal(r.statusCode, 204);
    assert.equal(r.headers['access-control-allow-origin'], ORIGIN);
    assert.equal(r.body, '');
    const got = await rows();
    assert.equal(got.length, 1);
    assert.deepEqual(
      [
        got[0].page,
        got[0].device,
        got[0].nav,
        got[0].conn,
        got[0].lcp_ms,
        got[0].cls,
        got[0].site_id,
        got[0].org_id,
      ],
      ['/orders/:id/track', 'desktop', 'navigate', '4g', 2100, 0.02, siteId, org],
    );
    assert.deepEqual(
      Object.keys(got[0]).sort(),
      [
        'browser',
        'cls',
        'conn',
        'device',
        'errors',
        'fcp_ms',
        'inp_ms',
        'lcp_ms',
        'load_ms',
        'nav',
        'org_id',
        'os',
        'page',
        'site_id',
        'ts',
        'ttfb_ms',
      ],
      'no address, no user agent',
    );
  });

  it('stores the browser family, the load time and the errors a visit hit, grouped by message', async () => {
    await post(
      beacon({
        u: '/errors-page',
        ld: 2200,
        br: 'Safari',
        os: 'iOS',
        ec: 2,
        e: ['ReferenceError: foo is not defined', 'Failed for sam@example.com'],
      }),
    );
    await rows();
    const v = (
      await q(`SELECT browser, os, load_ms, errors FROM rum_views WHERE page = '/errors-page'`)
    ).rows[0];
    assert.deepEqual(v, { browser: 'Safari', os: 'iOS', load_ms: 2200, errors: 2 });
    const e = (
      await q(
        `SELECT message, browser, page FROM rum_errors WHERE page = '/errors-page' ORDER BY message`,
      )
    ).rows;
    assert.deepEqual(
      e.map((r) => r.message),
      ['Failed for :email', 'ReferenceError: foo is not defined'],
      'no address of a person is kept',
    );
    assert.equal(e[0].browser, 'Safari');
  });

  it('answers 204 and stores nothing for a wrong origin, no origin, an unknown or disabled key, bad JSON and unusable numbers', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM rum_views')).rows[0].n;
    const cases: [string, ReturnType<typeof post>][] = [
      [
        'other origin',
        post(beacon(), { origin: 'https://evil.test', 'content-type': 'text/plain' }),
      ],
      [
        'look-alike origin',
        post(beacon(), {
          origin: 'https://shop.example.com.evil.test',
          'content-type': 'text/plain',
        }),
      ],
      ['no origin', post(beacon(), { 'content-type': 'text/plain' })],
      ['unknown key', post(beacon({ k: 'nope' }))],
      ['key of the wrong type', post(beacon({ k: 12 }))],
      ['long key', post(beacon({ k: 'k'.repeat(100) }))],
      ['bad json', post('{not json')],
      ['an array', post('[1,2]')],
      ['no numbers', post({ k: key, u: '/x' })],
      ['bad page', post(beacon({ u: '<script>' }))],
    ];
    for (const [name, p] of cases) {
      const r = await p;
      assert.equal(r.statusCode, 204, name);
      assert.equal(r.body, '', name);
    }
    await q('UPDATE rum_sites SET enabled = false WHERE id = $1', [siteId]);
    (ctx.app as unknown as { rumForget?: () => void }).rumForget?.();
    assert.equal((await post(beacon())).statusCode, 204);
    await q('UPDATE rum_sites SET enabled = true WHERE id = $1', [siteId]);
    (ctx.app as unknown as { rumForget?: () => void }).rumForget?.();
    assert.equal((await rows()).length, before);
  });

  it('refuses a large body and answers the CORS preflight', async () => {
    const big = await post(beacon({ pad: 'x'.repeat(5000) }));
    assert.equal(big.statusCode, 413);
    const pre = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/rum/v1',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.headers['access-control-allow-origin'], ORIGIN);
    assert.match(String(pre.headers['access-control-allow-methods']), /POST/);
  });

  it('serves the snippet to anyone, as JavaScript, cacheable', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/rum.js' });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /javascript/);
    assert.match(String(r.headers['cache-control']), /max-age=3600/);
    assert.match(r.body, /data-key/);
    assert.match(r.body, /doNotTrack/);
    assert.match(r.body, /sendBeacon/);
    assert.ok(
      !/document\.cookie|localStorage|sessionStorage/.test(r.body),
      'sets and reads no cookie or storage',
    );
  });

  it('keeps one site to a bounded number of distinct pages', async () => {
    const start = (
      await q('SELECT count(DISTINCT page)::int AS n FROM rum_views WHERE site_id = $1', [siteId])
    ).rows[0].n;
    for (let i = 0; i < MAX_PAGES_PER_SITE + 20; i++) await post(beacon({ u: `/page-${i}` }));
    const got = await rows();
    const distinct = new Set(got.map((r) => r.page));
    assert.ok(distinct.has('(other)'));
    assert.ok(
      distinct.size <= MAX_PAGES_PER_SITE + 1,
      `${distinct.size} distinct pages, ${start} before`,
    );
  });

  it('is cleared with its site and kept only for the retention period', async () => {
    await q(
      `INSERT INTO rum_views (site_id, org_id, ts, page, device, lcp_ms) VALUES ($1, $2, now() - interval '30 days', '/old', 'desktop', 1000)`,
      [siteId, org],
    );
    await retentionTick(ctx.db, ctx.cfg);
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM rum_views WHERE page = '/old'`)).rows[0].n,
      0,
    );
    assert.ok(
      (await q('SELECT count(*)::int AS n FROM rum_views')).rows[0].n > 0,
      'recent reports stay',
    );
    await q('DELETE FROM rum_sites WHERE id = $1', [siteId]);
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM rum_views WHERE site_id = $1', [siteId])).rows[0].n,
      0,
    );
    void ADMIN;
  });
});

describe('real-user reports: one bad report does not stop the others', () => {
  let ctx: TestCtx;
  let org = '';
  const send = (k: string, o: Record<string, unknown> = {}) =>
    ctx.app.inject({
      method: 'POST',
      url: '/rum/v1',
      headers: { origin: 'https://shop.example.com', 'content-type': 'text/plain' },
      payload: JSON.stringify({ k, u: '/a', lcp: 1000, ...o }),
    });
  const site = async (key: string) =>
    (
      await ctx.db.query(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, $2, $2, ARRAY['shop.example.com']) RETURNING id`,
        [org, key],
      )
    ).rows[0].id as string;
  const count = async (table: 'rum_views' | 'rum_errors', id: string) =>
    (
      await ctx.db.query(
        table === 'rum_views'
          ? 'SELECT count(*)::int AS n FROM rum_views WHERE site_id = $1'
          : 'SELECT count(*)::int AS n FROM rum_errors WHERE site_id = $1',
        [id],
      )
    ).rows[0].n as number;
  /** Waits for the writer (it runs every second) until there are `n` rows, at most five seconds. */
  const reaches = async (table: 'rum_views' | 'rum_errors', id: string, n: number) => {
    for (let i = 0; i < 25 && (await count(table, id)) < n; i++)
      await new Promise((r) => setTimeout(r, 200));
    return count(table, id);
  };
  before(async () => {
    ctx = await makeApp({ rumRatePerMin: 400 });
    org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps an error message with a character the database cannot store, and the ones after it', async () => {
    const id = await site('nul-0123456789');
    await send('nul-0123456789', { ec: 1, e: ['Bad\u0000 character in a message'] });
    await send('nul-0123456789', { ec: 1, e: ['An ordinary message'] });
    assert.equal(await reaches('rum_errors', id, 2), 2);
  });

  it('goes on writing for every other site after one is deleted with reports still waiting', async () => {
    const [gone, kept] = [await site('gone-0123456789'), await site('kept-0123456789')];
    await send('gone-0123456789');
    await send('kept-0123456789');
    assert.equal(await reaches('rum_views', gone, 1), 1);
    // deleted elsewhere (another replica, the API): this one still knows the key for up to a minute
    await ctx.db.query('DELETE FROM rum_sites WHERE id = $1', [gone]);
    await send('gone-0123456789');
    await send('kept-0123456789');
    assert.equal(await reaches('rum_views', kept, 2), 2);
  });
});

describe('real-user reports: limits', () => {
  it('answers 429 to an address that sends too many, and stops a site at its own limit', async () => {
    const ctx = await makeApp({ rumRatePerMin: 5, rumSiteRatePerMin: 3 });
    try {
      const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
      await ctx.db.query(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Shop', 'key-limit-0123456789', ARRAY['shop.example.com'])`,
        [org],
      );
      const send = () =>
        ctx.app.inject({
          method: 'POST',
          url: '/rum/v1',
          headers: { origin: 'https://shop.example.com', 'content-type': 'text/plain' },
          payload: JSON.stringify({ k: 'key-limit-0123456789', u: '/a', lcp: 1000 }),
        });
      const codes: number[] = [];
      for (let i = 0; i < 8; i++) codes.push((await send()).statusCode);
      assert.deepEqual(
        codes,
        [204, 204, 204, 204, 204, 429, 429, 429],
        'five reports a minute from one address',
      );
      assert.ok((await send()).headers['retry-after']);
      await new Promise((r) => setTimeout(r, 1300));
      assert.equal(
        (await ctx.db.query('SELECT count(*)::int AS n FROM rum_views')).rows[0].n,
        3,
        'the site limit of 3 a minute held, though the address limit let five through',
      );
    } finally {
      await ctx.close();
    }
  });
});
