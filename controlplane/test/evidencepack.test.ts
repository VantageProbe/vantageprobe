import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { evidenceFor, packDir } from '../src/evidence';
import { testConfig } from './helpers';

const read = async (b: NodeJS.ReadableStream) => {
  const c: Buffer[] = [];
  for await (const x of b as AsyncIterable<Buffer>) c.push(x);
  return Buffer.concat(c);
};

describe('evidence stored compressed', () => {
  const page = '<html>' + '<p>hello evidence</p>'.repeat(400) + '</html>';
  const video = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
  const make = async () => {
    const cfg = testConfig();
    const store = evidenceFor(cfg);
    const dir = await store.scratch();
    await fsp.mkdir(path.join(dir, 'html'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'html', 'index.html'), page);
    await fsp.writeFile(path.join(dir, 'tiny.txt'), 'small');
    await fsp.writeFile(path.join(dir, 'v.webm'), video);
    await store.put('job-1', dir);
    return { cfg, store };
  };

  it('packs text, leaves media and tiny files, and serves under the real name', async () => {
    const { cfg, store } = await make();
    const onDisk = (await fsp.readdir(path.join(cfg.artifactDir, 'job-1', 'html'))).sort();
    assert.deepEqual(onDisk, ['index.html.pz']);
    assert.ok(
      (await fsp.stat(path.join(cfg.artifactDir, 'job-1', 'html', 'index.html.pz'))).size <
        page.length / 5,
      'much smaller than the page',
    );
    assert.deepEqual(
      (await store.list('job-1')).map((f) => f.name).sort(),
      ['html/index.html', 'tiny.txt', 'v.webm'],
      'listing shows real names',
    );
    const o = await store.open('job-1', 'html/index.html');
    assert.equal(o?.status, 200);
    assert.match(o!.headers['content-type'], /text\/html/);
    assert.equal((await read(o!.body)).toString(), page);
    assert.equal((await read((await store.open('job-1', 'tiny.txt'))!.body)).toString(), 'small');
  });

  it('keeps evidence stored before packing readable, and refuses hidden and escaping paths', async () => {
    const { cfg, store } = await make();
    await fsp.mkdir(path.join(cfg.artifactDir, 'job-old'));
    await fsp.writeFile(path.join(cfg.artifactDir, 'job-old', 'log.txt'), 'x'.repeat(5000));
    await fsp.writeFile(path.join(cfg.artifactDir, 'job-old', '.secret'), 'no');
    assert.equal((await read((await store.open('job-old', 'log.txt'))!.body)).length, 5000);
    assert.equal(await store.open('job-old', '.secret'), null);
    assert.equal(await store.open('job-old', '../job-1/v.webm'), null);
    assert.equal(await store.open('job-1', 'nope.txt'), null);
    assert.equal(await store.open('job-1', 'html'), null, 'a folder is not a file');
  });

  it('answers byte ranges on stored files so videos seek, and 416 outside them', async () => {
    const { store } = await make();
    const a = await store.open('job-1', 'v.webm', 'bytes=10-19');
    assert.equal(a?.status, 206);
    assert.equal(a?.headers['content-range'], `bytes 10-19/${video.length}`);
    assert.deepEqual([...(await read(a!.body))], [...video.subarray(10, 20)]);
    const tail = await store.open('job-1', 'v.webm', 'bytes=-5');
    assert.deepEqual([...(await read(tail!.body))], [...video.subarray(video.length - 5)]);
    assert.equal((await store.open('job-1', 'v.webm', 'bytes=99999-'))?.status, 416);
    assert.equal((await store.open('job-1', 'v.webm', 'bytes=garbage'))?.status, 416);
  });

  it('leaves a file alone when compressing would not make it smaller', async () => {
    const dir = await evidenceFor(testConfig()).scratch();
    const noise = Buffer.from(Array.from({ length: 4000 }, () => Math.floor(Math.random() * 256)));
    await fsp.writeFile(path.join(dir, 'random.json'), noise);
    assert.equal(await packDir(dir), 0);
    assert.deepEqual(await fsp.readdir(dir), ['random.json']);
  });
});
