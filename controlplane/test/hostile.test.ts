import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';

// What happens when the input is hostile or simply wrong. Two sweeps over every route the server registers: names that try to break out
// of the page must come back escaped on every page that shows them, and no route may answer 500 to a body or an id it cannot use.
const XSS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "'><svg/onload=alert(1)>",
  '</textarea><script>alert(2)</script>',
  '{{#each x}}{{this}}{{/each}}',
  "'; DROP TABLE checks; --",
  '‮evil‬',
  'a'.repeat(5000),
  '\u0000nul\u0000',
];

describe('hostile and malformed input', () => {
  let ctx: TestCtx;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const post = (url: string, payload: Record<string, string | string[]>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  const routes = () => {
    const found: { method: string; path: string }[] = [];
    for (const line of ctx.app.printRoutes({ commonPrefix: false }).split('\n')) {
      const m = /(\/\S*) \(([A-Z, ]+)\)/.exec(line);
      if (!m) continue;
      for (const method of m[2].split(', ')) {
        if (method !== 'HEAD' && method !== 'OPTIONS') found.push({ method, path: m[1] });
      }
    }
    return found;
  };

  it('never writes a name into a page without escaping it', async () => {
    const stored = { agents: 0, checks: 0, channels: 0, boards: 0, pages: 0, slos: 0, windows: 0 };
    const ok = (status: number) => status === 200 || status === 302;
    for (const [i, bad] of XSS.entries()) {
      stored.agents += Number(
        ok((await post('/agents', { name: `agent${i}`, site: bad })).statusCode),
      );
      stored.checks += Number(
        ok(
          (
            await post('/checks', {
              name: bad,
              type: 'http',
              target: 'https://example.com/',
              interval_seconds: '60',
              timeout_seconds: '30',
              enabled: 'on',
              all_agents: 'on',
            })
          ).statusCode,
        ),
      );
      stored.channels += Number(
        ok(
          (
            await post('/alerts/channels', {
              name: bad,
              kind: 'webhook',
              url: 'https://hooks.example.com/x',
            })
          ).statusCode,
        ),
      );
      stored.boards += Number(
        ok((await post('/boards', { name: bad, start: 'starter' })).statusCode),
      );
      stored.pages += Number(
        ok((await post('/status-pages', { title: bad, slug: `s${i}` })).statusCode),
      );
      stored.slos += Number(
        ok((await post('/slos', { name: bad, objective: '99.9', window_days: '30' })).statusCode),
      );
      stored.windows += Number(
        ok(
          (
            await post('/maintenance', {
              name: bad,
              check_id: '',
              agent_id: '',
              start_now: 'on',
              duration_minutes: '60',
              tz_offset: '0',
            })
          ).statusCode,
        ),
      );
      await post('/variables/set', { name: `V${i}`, value: bad });
    }
    // the escaping check below only means something if the hostile names were accepted and stored
    for (const [kind, n] of Object.entries(stored))
      assert.ok(n >= 4, `only ${n} hostile ${kind} were stored`);

    const pages = [
      '/',
      '/checks',
      '/agents',
      '/map',
      '/mesh',
      '/alerts',
      '/boards',
      '/status-pages',
      '/variables',
      '/maintenance',
      '/slos',
      '/dashboards',
      '/insights',
      '/changes',
      '/audit',
      '/runs',
    ];
    const raw: string[] = [];
    const bodies: Record<string, string> = {};
    for (const p of pages) {
      const res = await get(p);
      assert.ok(res.statusCode < 500, `${p} answered ${res.statusCode}`);
      bodies[p] = res.body;
      for (const bad of XSS.slice(0, 5)) {
        if (res.body.includes(bad) && !bad.startsWith('{{'))
          raw.push(`${p} shows ${bad.slice(0, 30)} unescaped`);
      }
    }
    assert.deepEqual(raw, []);
    for (const p of [
      '/checks',
      '/agents',
      '/alerts',
      '/boards',
      '/status-pages',
      '/slos',
      '/maintenance',
    ]) {
      assert.match(
        bodies[p],
        /&lt;script&gt;alert\(1\)&lt;\/script&gt;|&lt;img src=x onerror/,
        `${p} shows a stored hostile name, escaped`,
      );
    }
  });

  it('answers a client error, not a server error, to every route given nonsense', async () => {
    const skip =
      /logout|\/settings\/members|\/org\/|\/settings\/teams|\/scim\/|\/api\/v1\/agent\/|\/rum\/|\/ping\/|\/heartbeat|\/login|\/oidc/;
    const bodies: { type: string; payload: string }[] = [
      { type: 'application/x-www-form-urlencoded', payload: '' },
      { type: 'application/x-www-form-urlencoded', payload: 'name=' + 'x'.repeat(100000) },
      {
        type: 'application/x-www-form-urlencoded',
        payload: 'name[]=1&name[]=2&id=not-a-uuid&limit=-5&page=abc&days=1e9',
      },
      {
        type: 'application/x-www-form-urlencoded',
        payload: 'name=%00%00&type=%ff%fe&target=%0d%0aX-Evil:1',
      },
      { type: 'application/json', payload: '{"name":' },
      {
        type: 'application/json',
        payload: '{"name":["a"],"type":{"x":1},"config":"str","interval_seconds":"abc"}',
      },
      { type: 'application/json', payload: 'null' },
      { type: 'text/plain', payload: 'hello' },
    ];
    const bad: string[] = [];
    const swept = routes().filter(({ path }) => !skip.test(path));
    assert.ok(swept.length > 150, `only ${swept.length} routes were swept`);
    for (const { method, path } of swept) {
      const url = path.replace(/:[A-Za-z_]+/g, 'not-a-real-id').replace(/\*/g, 'x');
      const attempts = method === 'GET' ? [{ type: '', payload: '' }] : bodies;
      for (const b of attempts) {
        const res = await ctx.app.inject({
          method: method as 'GET',
          url,
          headers: { ...ADMIN, ...(b.type ? { 'content-type': b.type } : {}) },
          payload: b.payload || undefined,
        });
        if (res.statusCode >= 500)
          bad.push(
            `${method} ${url} (${b.type || 'no body'}, ${b.payload.slice(0, 24)}) -> ${res.statusCode}`,
          );
      }
    }
    assert.deepEqual(
      bad,
      [],
      `\n${bad.slice(0, 40).join('\n')}${bad.length > 40 ? `\n...and ${bad.length - 40} more` : ''}`,
    );
  });

  it('survives hostile query strings on every page', async () => {
    const queries = [
      '?check=not-a-uuid',
      '?limit=-1&offset=abc',
      '?range=999999999999',
      '?q=%00%ff',
      '?type[]=a&type[]=b',
      '?from=garbage&to=garbage',
      "?agent='; select 1;--",
    ];
    const bad: string[] = [];
    for (const { method, path } of routes()) {
      if (
        method !== 'GET' ||
        path.includes(':') ||
        path.includes('*') ||
        /logout|assets|healthz|readyz|metrics|rum\.js/.test(path)
      )
        continue;
      for (const q of queries) {
        const res = await get(path + q);
        if (res.statusCode >= 500) bad.push(`GET ${path}${q} -> ${res.statusCode}`);
      }
    }
    assert.deepEqual(bad, [], `\n${bad.slice(0, 40).join('\n')}`);
  });
});
