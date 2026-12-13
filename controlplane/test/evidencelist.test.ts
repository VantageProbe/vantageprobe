import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listFiles } from '../src/checkform';
import type { Config } from '../src/config';

describe('the pictures listed for a run', () => {
  it('lists each picture once: not the hashed copies Playwright keeps of what a test attached', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ev-'));
    const put = async (rel: string) => {
      const f = path.join(root, 'u1', rel);
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, 'x');
    };
    await put('test-results/x/0010-Open-after.png');
    await put('test-results/x/attachments/0010-Open-after-abc123.png');
    await put('test-results/x/video.webm');
    await put('test-results/x/trace.zip');
    await put('html/data/abc.png');
    const files = await listFiles({ artifactDir: root, s3Endpoint: '' } as unknown as Config, 'u1');
    assert.deepEqual(files.shots, ['test-results/x/0010-Open-after.png']);
    assert.equal(files.videos.length, 1);
    assert.equal(files.traces.length, 1);
    await fsp.rm(root, { recursive: true, force: true });
  });
});
