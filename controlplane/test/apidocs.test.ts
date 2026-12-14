import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { API_ROUTES } from '../src/api';
import { ENDPOINTS, TAGS, documentedRoutes, openApiFrom } from '../src/apidocs';
import { curlFor } from '../src/apipage';
import { assertHas } from './dom';

describe('API reference', () => {
  let ctx: TestCtx;
  const bearer = { authorization: 'Bearer cs_docs' };
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://vantageprobe.example.com' });
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs LIMIT 1), 't', $1, 'admin', 'x')`,
      [sha256('cs_docs')],
    );
    await ctx.app.ready();
  });
  after(async () => {
    await ctx.close();
  });

  it('describes every route the server has, and nothing it does not', () => {
    const doc = new Set(documentedRoutes());
    assert.deepEqual(
      [...API_ROUTES].filter((r) => !doc.has(r)).sort(),
      [],
      'routes missing from src/apidocs.ts',
    );
    assert.deepEqual(
      [...doc].filter((r) => !API_ROUTES.has(r)).sort(),
      [],
      'documented routes that do not exist',
    );
    assert.equal(doc.size, ENDPOINTS.length, 'no endpoint is listed twice');
  });

  it('gives every endpoint a summary, a known section, and describes every field', () => {
    for (const e of ENDPOINTS) {
      assert.ok(e.summary.length > 5, e.path);
      assert.ok(
        TAGS.some((t) => t.id === e.tag),
        `${e.method} ${e.path} has an unknown section`,
      );
      for (const p of e.path.match(/\{(\w+)\}/g) ?? [])
        assert.ok(
          e.params?.some((x) => `{${x.name}}` === p),
          `${e.method} ${e.path} does not describe ${p}`,
        );
      for (const x of [...(e.params ?? []), ...(e.query ?? []), ...(e.body ?? [])])
        assert.ok(x.desc.length > 2, `${e.path} ${x.name}`);
      if (e.method === 'GET') assert.ok(!e.body, `${e.path} is a GET with a body`);
    }
  });

  it('serves an OpenAPI document with the same content, without sign-in', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    assert.equal(r.statusCode, 200);
    const spec = r.json();
    assert.equal(spec.openapi, '3.0.3');
    assert.equal(
      Object.values(spec.paths as Record<string, object>).reduce(
        (n, p) => n + Object.keys(p).length,
        0,
      ),
      ENDPOINTS.length,
    );
    const op = spec.paths['/api/v1/org/checks'].post;
    assert.deepEqual(op.requestBody.content['application/json'].schema.required, [
      'name',
      'type',
      'interval_seconds',
    ]);
    assert.ok(op.responses['201']);
    assert.equal(op.tags[0], 'Checks');
    assert.equal(spec.paths['/api/v1/org/checks/{id}'].delete.responses['204'].description, 'Done');
    assert.equal(openApiFrom('9.9.9', 'https://x').info.version, '9.9.9');
  });

  it('shows the reference page with every endpoint, a working example and the real base address', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api-docs', headers: ADMIN });
    assert.equal(r.statusCode, 200);
    for (const t of TAGS) assert.match(r.body, new RegExp(`id="tag-${t.id}"`));
    assert.equal((r.body.match(/class="ep"/g) ?? []).length, ENDPOINTS.length);
    assert.match(
      r.body,
      /curl -X POST &quot;http:\/\/|curl -X POST "http:\/\/|curl -X POST &quot;/,
    );
    assert.match(r.body, /api\/v1\/org\/whoami/);
    assert.match(r.body, /apidocs\.js/);
    assert.match(r.body, /request limit|requests a minute/);
    assertHas(r.body, '[href="/api-docs"]', undefined, 'it is a tab of Settings');
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/api-docs', headers: VIEWER })).statusCode,
      200,
      'anyone signed in may read it',
    );
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/api-docs' })).statusCode, 401);
  });

  it('writes a curl command that is right for each kind of endpoint', () => {
    const find = (m: string, p: string) => ENDPOINTS.find((e) => e.method === m && e.path === p)!;
    assert.equal(
      curlFor('https://p.example', find('GET', '/whoami')),
      'curl "https://p.example/api/v1/org/whoami" \\\n  -H "Authorization: Bearer $VANTAGEPROBE_TOKEN"',
    );
    const post = curlFor('https://p.example', find('POST', '/checks'));
    assert.match(post, /^curl -X POST "https:\/\/p\.example\/api\/v1\/org\/checks"/);
    assert.match(post, /-H "Content-Type: application\/json"/);
    const body = JSON.parse(/-d '(.*)'/.exec(post)![1]);
    assert.deepEqual(Object.keys(body).sort(), ['interval_seconds', 'name', 'type']);
    assert.equal(body.type, 'http');
    assert.match(
      curlFor('https://p.example', find('GET', '/checks/{id}/run-status')),
      /checks\/<id>\/run-status\?jobs=example/,
    );
    assert.match(
      curlFor('https://p.example', find('DELETE', '/checks/{id}')),
      /-X DELETE "https:\/\/p\.example\/api\/v1\/org\/checks\/<id>"/,
    );
  });

  it('answers every endpoint that needs nothing but a token as documented', async () => {
    const gets = ENDPOINTS.filter(
      (e) =>
        e.method === 'GET' &&
        !e.params?.length &&
        !e.query?.some((q) => q.required) &&
        e.path !== '/sla',
    ); // /sla needs a month or a range
    assert.ok(gets.length >= 10, String(gets.length));
    for (const e of gets) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org${e.path}`,
        headers: bearer,
      });
      assert.equal(r.statusCode, e.status ?? 200, `${e.path}: ${r.body.slice(0, 120)}`);
      if (e.example && typeof e.example === 'object' && !Array.isArray(e.example)) {
        const keys = Object.keys(r.json());
        for (const k of Object.keys(e.example as object))
          if (
            [
              'events',
              'checks',
              'agents',
              'rules',
              'channels',
              'secrets',
              'files',
              'firing',
            ].includes(k)
          )
            assert.ok(
              keys.includes(k),
              `${e.path} should return "${k}" as documented (got ${keys.join(', ')})`,
            );
      }
    }
  });

  it('refuses writes from a read-only token on documented write endpoints', async () => {
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs LIMIT 1), 'ro', $1, 'viewer', 'x')`,
      [sha256('cs_ro')],
    );
    for (const e of ENDPOINTS.filter((x) => x.method !== 'GET' || x.admin)) {
      const r = await ctx.app.inject({
        method: e.method,
        url: `/api/v1/org${e.path.replace(/\{(\w+)\}/g, 'x')}`,
        headers: { authorization: 'Bearer cs_ro', 'content-type': 'application/json' },
        payload: e.method === 'GET' ? undefined : '{}',
      });
      assert.equal(r.statusCode, 403, `${e.method} ${e.path}`);
    }
  });
});
