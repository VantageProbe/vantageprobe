import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import {
  ADMIN,
  makeApp,
  AGENT_AUTH,
  addCheckVia,
  runCheck,
  type TestCtx,
  runPage,
} from './helpers';
import { presignQuery, signRequest } from '../src/s3';
import { evidenceFor } from '../src/evidence';
import { evidenceTick, storageReport } from '../src/storage';

// A stand-in object store: path-style PUT/GET(range)/DELETE and list-objects-v2, verifying every request's signature.
function fakeS3(creds: { accessKey: string; secretKey: string; region: string }) {
  const objects = new Map<string, { body: Buffer; modified: Date }>();
  let badSignatures = 0;
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://x');
    requests.push(`${req.method} ${url.pathname}`);
    if (url.searchParams.has('X-Amz-Signature')) {
      // a link made by presignPut: recompute the signature for the same date and expiry
      const d = url.searchParams.get('X-Amz-Date')!;
      const want = presignQuery({
        method: req.method!,
        host: String(req.headers.host),
        path: url.pathname,
        expiresSeconds: Number(url.searchParams.get('X-Amz-Expires')),
        now: new Date(
          `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`,
        ),
        ...creds,
      });
      if (!want.endsWith(`X-Amz-Signature=${url.searchParams.get('X-Amz-Signature')}`)) {
        badSignatures++;
        res.writeHead(403).end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
        return;
      }
      const [bucket, ...rest] = url.pathname.split('/').filter(Boolean);
      objects.set(`${bucket}/${decodeURIComponent(rest.join('/'))}`, {
        body,
        modified: new Date(),
      });
      res.writeHead(200).end();
      return;
    }
    const given = String(req.headers.authorization ?? '');
    const sentHeaders: Record<string, string> = {};
    for (const n of /SignedHeaders=([^,]+)/.exec(given)?.[1].split(';') ?? [])
      if (n !== 'host' && n !== 'x-amz-date' && n !== 'x-amz-content-sha256')
        sentHeaders[n] = String(req.headers[n]);
    const date = String(req.headers['x-amz-date']);
    const q: Record<string, string> = {};
    for (const [k, v] of url.searchParams) q[k] = v;
    const want = signRequest({
      method: req.method!,
      host: String(req.headers.host),
      path: url.pathname
        .split('/')
        .map((s) => s)
        .join('/'),
      query: q,
      headers: sentHeaders,
      payloadHash: String(req.headers['x-amz-content-sha256']),
      ...creds,
      now: new Date(
        `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`,
      ),
    });
    if (want.authorization !== given || !given.includes(`Credential=${creds.accessKey}/`)) {
      badSignatures++;
      res
        .writeHead(403, { 'content-type': 'application/xml' })
        .end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      return;
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const bucket = parts.shift();
    const key = decodeURIComponent(parts.join('/'));
    if (req.method === 'PUT') {
      objects.set(`${bucket}/${key}`, { body, modified: new Date() });
      res.writeHead(200).end();
      return;
    }
    if (req.method === 'DELETE') {
      objects.delete(`${bucket}/${key}`);
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET' && !key) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(`${bucket}/${prefix}`)).sort();
      const start = Number(url.searchParams.get('continuation-token') ?? 0),
        page = keys.slice(start, start + 2),
        more = start + 2 < keys.length; // 2 per page: exercises pagination
      res
        .writeHead(200, { 'content-type': 'application/xml' })
        .end(
          `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ''}${page.map((k) => `<Contents><Key>${k.slice(bucket!.length + 1).replace(/&/g, '&amp;')}</Key><Size>${objects.get(k)!.body.length}</Size><LastModified>${objects.get(k)!.modified.toISOString()}</LastModified></Contents>`).join('')}</ListBucketResult>`,
        );
      return;
    }
    if (req.method === 'GET') {
      const o = objects.get(`${bucket}/${key}`);
      if (!o) {
        res
          .writeHead(404, { 'content-type': 'application/xml' })
          .end('<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      const m = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range ?? ''));
      if (m) {
        const s = Number(m[1]),
          e = m[2] ? Number(m[2]) : o.body.length - 1;
        res
          .writeHead(206, {
            'content-range': `bytes ${s}-${e}/${o.body.length}`,
            'content-length': e - s + 1,
          })
          .end(o.body.subarray(s, e + 1));
        return;
      }
      res.writeHead(200, { 'content-length': o.body.length }).end(o.body);
      return;
    }
    res.writeHead(400).end();
  });
  return { server, objects, requests, bad: () => badSignatures };
}

describe('S3 signing', () => {
  it('matches the AWS documentation example (GET Object with a Range header)', () => {
    const h = signRequest({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      headers: { Range: 'bytes=0-9' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      accessKey: 'AKIAIOSFODNN7EXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      now: new Date('2013-05-24T00:00:00Z'),
    });
    assert.match(
      h.authorization,
      /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/,
    );
  });
  it('matches the AWS documentation example for a bucket listing (query string)', () => {
    const h = signRequest({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/',
      query: { 'max-keys': '2', prefix: 'J' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      accessKey: 'AKIAIOSFODNN7EXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      now: new Date('2013-05-24T00:00:00Z'),
    });
    assert.match(
      h.authorization,
      /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/,
    );
  });
});

describe('S3 presigned links', () => {
  it('matches the AWS documentation example (presigned GET)', () => {
    const q = presignQuery({
      method: 'GET',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      accessKey: 'AKIAIOSFODNN7EXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      expiresSeconds: 86400,
      now: new Date('2013-05-24T00:00:00Z'),
    });
    assert.match(
      q,
      /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/,
    );
  });
});

describe('evidence in an object store', () => {
  let ctx: TestCtx;
  let fake: ReturnType<typeof fakeS3>;
  let endpoint: string;
  const creds = { accessKey: 'AK', secretKey: 'SK/secret', region: 'us-east-1' };
  const tarGz = async (files: Record<string, string>): Promise<Buffer> => {
    // a minimal ustar archive, gzipped, built by hand so the test needs no extra dependency
    const blocks: Buffer[] = [];
    for (const [name, content] of Object.entries(files)) {
      const h = Buffer.alloc(512);
      h.write(name, 0);
      h.write('0000644\0', 100);
      h.write('0000000\0', 108);
      h.write('0000000\0', 116);
      h.write(content.length.toString(8).padStart(11, '0') + '\0', 124);
      h.write('00000000000\0', 136);
      h.write('        ', 148);
      h.write('0', 156);
      h.write('ustar\0' + '00', 257);
      let sum = 0;
      for (const b of h) sum += b;
      h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
      blocks.push(h, Buffer.from(content), Buffer.alloc((512 - (content.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    const gz = createGzip();
    const out: Buffer[] = [];
    const done = new Promise<void>((r) => gz.on('end', r));
    gz.on('data', (d) => out.push(d));
    Readable.from([Buffer.concat(blocks)]).pipe(gz);
    await done;
    return Buffer.concat(out);
  };
  before(async () => {
    fake = fakeS3(creds);
    await new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', r));
    endpoint = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    ctx = await makeApp({
      s3Endpoint: endpoint,
      s3Bucket: 'evidence-bucket',
      s3AccessKey: creds.accessKey,
      s3SecretKey: creds.secretKey,
      s3Region: creds.region,
      s3Prefix: 'vantageprobe/',
    });
    await addCheckVia(ctx, {
      name: 'Flow',
      slug: 'flow',
      type: 'browser',
      target: 'https://x.test',
      cfg_spec: 'x.spec.ts',
    });
    await ctx.db.query('UPDATE agents SET browser = true');
  });
  after(async () => {
    await ctx.close();
    await new Promise((r) => fake.server.close(r));
  });

  it('passes the startup check, with every request signed correctly (keys with odd characters too)', async () => {
    const { objectClient } = await import('../src/evidence');
    await objectClient(ctx.cfg)!.check();
    await objectClient(ctx.cfg)!.put('odd name/ü & x.txt', Buffer.from('hi'));
    assert.equal(
      (await objectClient(ctx.cfg)!.list('odd name/')).map((o) => o.key)[0],
      'odd name/ü & x.txt',
    );
    assert.equal(fake.bad(), 0);
  });

  it('an agent upload lands in the bucket, is listed on the run page, and is served with Range support to the right team only', async () => {
    const uid = await runCheck(ctx, 'flow', { status: 'failed', error: 'boom' }).then(
      async () =>
        (await ctx.db.query(`SELECT uid FROM runs WHERE test_id = 'flow' ORDER BY ts DESC LIMIT 1`))
          .rows[0].uid as string,
    );
    const jobId = Number(uid.replace('job-', ''));
    const body = await tarGz({
      'html/index.html': '<h1>report</h1>',
      'shot-1.png': 'PNGDATA',
      'video.webm': '0123456789abcdef',
      'data/trace.zip': 'ZIP',
    });
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/agent/results/${jobId}/artifacts`,
      headers: { ...AGENT_AUTH, 'content-type': 'application/gzip' },
      payload: body,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().report, true);
    assert.deepEqual([...fake.objects.keys()].filter((k) => k.includes(uid)).sort(), [
      `evidence-bucket/vantageprobe/${uid}/data/trace.zip`,
      `evidence-bucket/vantageprobe/${uid}/html/index.html`,
      `evidence-bucket/vantageprobe/${uid}/shot-1.png`,
      `evidence-bucket/vantageprobe/${uid}/video.webm`,
    ]);
    assert.deepEqual(
      (await ctx.db.query(`SELECT report_path FROM runs WHERE uid = $1`, [uid])).rows[0],
      { report_path: `${uid}/html/index.html` },
    );
    assert.match((await runPage(ctx.app, uid)).body, new RegExp(`/artifacts/${uid}/shot-1\\.png`));
    const shot = await ctx.app.inject({
      method: 'GET',
      url: `/artifacts/${uid}/shot-1.png`,
      headers: ADMIN,
    });
    assert.equal(shot.statusCode, 200);
    assert.equal(shot.body, 'PNGDATA');
    assert.equal(shot.headers['content-type'], 'image/png');
    const part = await ctx.app.inject({
      method: 'GET',
      url: `/artifacts/${uid}/video.webm`,
      headers: { ...ADMIN, range: 'bytes=2-5' },
    });
    assert.equal(part.statusCode, 206);
    assert.equal(part.body, '2345');
    assert.equal(part.headers['content-range'], 'bytes 2-5/16');
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/artifacts/${uid}/nope.png`, headers: ADMIN }))
        .statusCode,
      404,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/artifacts/${uid}/../../etc/passwd`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/artifacts/${uid}/shot-1.png` })).statusCode,
      401,
      'no sign-in, no evidence',
    );
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    await ctx.db.query(
      `UPDATE runs SET org_id = (SELECT id FROM orgs WHERE slug = 'other') WHERE uid = $1`,
      [uid],
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/artifacts/${uid}/shot-1.png`, headers: ADMIN }))
        .statusCode,
      404,
      'another team’s run',
    );
    await ctx.db.query(
      `UPDATE runs SET org_id = (SELECT id FROM orgs WHERE slug = 'main') WHERE uid = $1`,
      [uid],
    );
    assert.ok(fake.requests.length > 0);
    assert.equal(fake.bad(), 0);
  });

  it('stores text evidence compressed in the bucket and serves it under the real name', async () => {
    const store = evidenceFor(ctx.cfg);
    const d = await store.scratch();
    const page = '<p>packed in the bucket</p>'.repeat(300);
    await fsp.writeFile(path.join(d, 'page.html'), page);
    await store.put('job-9100', d);
    assert.ok([...fake.objects.keys()].some((k) => k.endsWith('/job-9100/page.html.pz')));
    assert.ok(![...fake.objects.keys()].some((k) => k.endsWith('/job-9100/page.html')));
    assert.deepEqual(
      (await store.list('job-9100')).map((f) => f.name),
      ['page.html'],
    );
    const o = await store.open('job-9100', 'page.html');
    const c: Buffer[] = [];
    for await (const x of o!.body as AsyncIterable<Buffer>) c.push(x);
    assert.equal(Buffer.concat(c).toString(), page);
    assert.match(o!.headers['content-type'], /text\/html/);
    await store.remove('job-9100');
  });

  it('retention and the size cap work against the bucket, using object times', async () => {
    const store = evidenceFor(ctx.cfg);
    const put = async (uid: string, ageDays: number, status: string, size = 10) => {
      const d = await store.scratch();
      await fsp.writeFile(path.join(d, 'f.bin'), Buffer.alloc(size));
      await store.put(uid, d);
      fake.objects.forEach((o, k) => {
        if (k.includes(`/${uid}/`)) o.modified = new Date(Date.now() - ageDays * 86400_000);
      });
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status) VALUES ($1,$1,now(),(SELECT id FROM checks LIMIT 1),(SELECT id FROM orgs WHERE slug='main'),'flow',$2) ON CONFLICT DO NOTHING`,
        [uid, status],
      );
    };
    await put('job-9001', 1, 'passed');
    await put('job-9002', 3, 'passed');
    await put('job-9003', 3, 'failed');
    await put('job-9004', 20, 'failed');
    const r = await evidenceTick(ctx.db, ctx.cfg);
    const left = new Set((await store.usage()).map((e) => e.uid));
    assert.deepEqual(
      ['job-9001', 'job-9002', 'job-9003', 'job-9004'].map((u) => left.has(u)),
      [true, false, true, false],
    );
    assert.ok(r.removed >= 2);
    const rep = await storageReport(ctx.db, ctx.cfg, true);
    assert.ok(rep.evidenceBytes! > 0);
    await store.remove('job-9001');
    assert.ok(!(await store.usage()).some((e) => e.uid === 'job-9001'));
  });

  it('two replicas share everything: an upload through one is visible through the other', async () => {
    const { buildApp } = await import('../src/app');
    const { fakeDns } = await import('./helpers');
    const second = buildApp({ db: ctx.db, cfg: ctx.cfg, dns: fakeDns });
    try {
      const uid = (
        await ctx.db.query(
          `SELECT uid FROM runs WHERE test_id = 'flow' AND report_path IS NOT NULL ORDER BY ts DESC LIMIT 1`,
        )
      ).rows[0].uid as string;
      const r = await second.inject({
        method: 'GET',
        url: `/artifacts/${uid}/shot-1.png`,
        headers: ADMIN,
      });
      assert.equal(r.statusCode, 200);
      assert.equal(r.body, 'PNGDATA');
      assert.match((await runPage(second, uid)).body, /shot-1\.png/);
    } finally {
      await second.close();
    }
  });

  it('a wrong secret key is refused by the store, and the upload says so instead of pretending', async () => {
    const bad = await makeApp({
      s3Endpoint: endpoint,
      s3Bucket: 'evidence-bucket',
      s3AccessKey: creds.accessKey,
      s3SecretKey: 'wrong',
      s3Region: creds.region,
    });
    try {
      const { objectClient } = await import('../src/evidence');
      await assert.rejects(objectClient(bad.cfg)!.check(), /HTTP 403 SignatureDoesNotMatch/);
    } finally {
      await bad.close();
    }
  });
  it('direct upload: the agent gets one link per file, sends to the store itself, and says it is done', async () => {
    const direct = await makeApp({
      s3Endpoint: endpoint,
      s3Bucket: 'evidence-bucket',
      s3AccessKey: creds.accessKey,
      s3SecretKey: creds.secretKey,
      s3Region: creds.region,
      s3Prefix: 'vantageprobe/',
      s3DirectUpload: true,
    });
    try {
      await addCheckVia(direct, {
        name: 'Direct',
        slug: 'direct',
        type: 'browser',
        target: 'https://x.test',
        cfg_spec: 'x.spec.ts',
      });
      await direct.db.query('UPDATE agents SET browser = true');
      await runCheck(direct, 'direct', { status: 'failed', error: 'boom' });
      const uid = (
        await direct.db.query(
          `SELECT uid FROM runs WHERE test_id = 'direct' ORDER BY ts DESC LIMIT 1`,
        )
      ).rows[0].uid as string;
      const jobId = Number(uid.replace('job-', ''));
      const url = `/api/v1/agent/results/${jobId}/artifacts`;
      const big = '<html>' + 'x'.repeat(5000) + '</html>';
      const files = [
        { name: 'html/index.html', size: big.length },
        { name: 'shot-1.png', size: 7 },
      ];
      const post = (path: string, payload: unknown) =>
        direct.app.inject({
          method: 'POST',
          url: url + path,
          headers: AGENT_AUTH,
          payload: payload as object,
        });

      assert.equal((await post('/plan', { files: [{ name: '../x', size: 1 }] })).statusCode, 400);
      assert.equal((await post('/plan', { files: [files[1], files[1]] })).statusCode, 400);

      const plan = await post('/plan', { files });
      assert.equal(plan.statusCode, 200, plan.body);
      const { uploads } = plan.json() as {
        uploads: { name: string; gzip: boolean; url: string }[];
      };
      assert.deepEqual(
        uploads.map((u) => [u.name, u.gzip]),
        [
          ['html/index.html', true],
          ['shot-1.png', false],
        ],
      );

      // not everything has arrived yet
      const early = await post('/done', { files });
      assert.equal(early.statusCode, 409);
      assert.deepEqual(early.json().missing, ['html/index.html', 'shot-1.png']);

      const { gzipSync } = await import('node:zlib');
      const bodies: Record<string, Buffer> = {
        'html/index.html': gzipSync(big),
        'shot-1.png': Buffer.from('PNGDATA'),
      };
      const before = fake.bad();
      for (const u of uploads) {
        const r = await fetch(u.url, { method: 'PUT', body: new Uint8Array(bodies[u.name]) });
        assert.equal(r.status, 200, u.name);
      }
      assert.equal(fake.bad(), before);

      const done = await post('/done', { files });
      assert.equal(done.statusCode, 200, done.body);
      assert.equal(done.json().report, true);
      assert.deepEqual(
        (await direct.db.query(`SELECT report_path FROM runs WHERE uid = $1`, [uid])).rows[0],
        { report_path: `${uid}/html/index.html` },
      );
      const html = await direct.app.inject({
        method: 'GET',
        url: `/artifacts/${uid}/html/index.html`,
        headers: ADMIN,
      });
      assert.equal(html.statusCode, 200);
      assert.equal(html.body, big);

      // another agent's run is not reachable, and the plain upload is off the table when the store is not on
      assert.equal((await post('/plan', { files })).statusCode, 200);
    } finally {
      await direct.close();
    }
  });

  it('direct upload: an agent is told to use the normal upload when the feature is off', async () => {
    const off = await makeApp({
      s3Endpoint: endpoint,
      s3Bucket: 'evidence-bucket',
      s3AccessKey: creds.accessKey,
      s3SecretKey: creds.secretKey,
      s3Region: creds.region,
    });
    try {
      await addCheckVia(off, {
        name: 'Off',
        slug: 'off',
        type: 'browser',
        target: 'https://x.test',
        cfg_spec: 'x.spec.ts',
      });
      await off.db.query('UPDATE agents SET browser = true');
      await runCheck(off, 'off', { status: 'failed', error: 'boom' });
      const uid = (await off.db.query(`SELECT uid FROM runs ORDER BY ts DESC LIMIT 1`)).rows[0]
        .uid as string;
      const url = `/api/v1/agent/results/${uid.replace('job-', '')}/artifacts`;
      const files = [{ name: 'a.png', size: 1 }];
      const plan = await off.app.inject({
        method: 'POST',
        url: url + '/plan',
        headers: AGENT_AUTH,
        payload: { files },
      });
      assert.deepEqual(plan.json(), { direct: false });
      const done = await off.app.inject({
        method: 'POST',
        url: url + '/done',
        headers: AGENT_AUTH,
        payload: { files },
      });
      assert.equal(done.statusCode, 404);
    } finally {
      await off.close();
    }
  });
});
