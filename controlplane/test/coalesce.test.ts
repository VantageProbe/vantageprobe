import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BusyError, Coalescer } from '../src/coalesce';

/** A runner whose rounds end when the test says so. */
function byHand() {
  const rounds: Array<{ key: string; items: number[]; finish: (e?: Error) => void }> = [];
  const run = (key: string, items: number[]) =>
    new Promise<number[]>((resolve, reject) => {
      rounds.push({
        key,
        items,
        finish: (e) => (e ? reject(e) : resolve(items.map((i) => i * 10))),
      });
    });
  return { rounds, run };
}
const soon = () => new Promise((r) => setImmediate(r));

describe('doing work for many callers in one go', () => {
  it('starts at once when nothing is running, and gathers what arrives meanwhile into the next round', async () => {
    const { rounds, run } = byHand();
    const c = new Coalescer<number, number>(run, { perKey: 1, maxItems: 100 });
    const first = c.add('a', 1);
    await soon();
    assert.deepEqual(
      rounds.map((r) => r.items),
      [[1]],
    );
    const later = [2, 3, 4].map((i) => c.add('a', i));
    await soon();
    assert.equal(rounds.length, 1, 'one round at a time for a key');
    assert.equal(c.waiting, 3);
    rounds[0].finish();
    assert.equal(await first, 10);
    await soon();
    assert.deepEqual(rounds[1].items, [2, 3, 4]);
    rounds[1].finish();
    assert.deepEqual(await Promise.all(later), [20, 30, 40], 'each caller gets its own answer');
    assert.equal(c.waiting, 0);
  });

  it('puts what is added in one go into one round', async () => {
    const { rounds, run } = byHand();
    const c = new Coalescer<number, number>(run, { perKey: 2, maxItems: 100 });
    const all = Array.from({ length: 50 }, (_, i) => c.add('a', i));
    await soon();
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0].items.length, 50);
    rounds[0].finish();
    await Promise.all(all);
  });

  it('holds a round to its size and weight, and lets something heavier than that go alone', async () => {
    const { rounds, run } = byHand();
    const c = new Coalescer<number, number>(run, { perKey: 10, maxItems: 3, maxWeight: 10 });
    const all = [
      c.add('a', 1, 4),
      c.add('a', 2, 4),
      c.add('a', 3, 4), // would make 12
      c.add('a', 4, 50),
      c.add('a', 5, 1),
      c.add('a', 6, 1),
      c.add('a', 7, 1),
      c.add('a', 8, 1), // a fourth
    ];
    await soon();
    assert.deepEqual(
      rounds.map((r) => r.items),
      [[1, 2], [3], [4], [5, 6, 7], [8]],
    );
    for (const r of rounds) r.finish();
    await Promise.all(all);
  });

  it('keeps keys apart, and does not let a busy one keep the others waiting', async () => {
    const { rounds, run } = byHand();
    const c = new Coalescer<number, number>(run, { perKey: 1, overall: 1, maxItems: 1 });
    const all = [c.add('busy', 1), c.add('busy', 2), c.add('busy', 3), c.add('quiet', 9)];
    for (let i = 0; i < 4; i++) {
      await soon();
      assert.equal(rounds.length, i + 1, 'one round at once over all keys');
      rounds[i].finish();
    }
    await Promise.all(all);
    assert.deepEqual(
      rounds.map((r) => [r.key, ...r.items]),
      [
        ['busy', 1],
        ['quiet', 9],
        ['busy', 2],
        ['busy', 3],
      ],
    );
  });

  it('turns new work away while the oldest has waited too long, without dropping what waits', async () => {
    const { rounds, run } = byHand();
    const c = new Coalescer<number, number>(run, { perKey: 1, maxItems: 10, maxWaitMs: 20 });
    const all = [c.add('a', 1)];
    await soon();
    all.push(c.add('a', 2));
    await new Promise((r) => setTimeout(r, 40));
    await assert.rejects(c.add('a', 3), BusyError);
    rounds[0].finish();
    await soon();
    all.push(c.add('a', 4));
    rounds[1].finish();
    await soon();
    rounds[2].finish();
    assert.deepEqual(await Promise.all(all), [10, 20, 40]);
  });

  it('tells every caller of a round when it fails, and goes on with the next', async () => {
    const { rounds, run } = byHand();
    const c = new Coalescer<number, number>(run, { perKey: 1, maxItems: 10 });
    const lost = [c.add('a', 1), c.add('a', 2)];
    await soon();
    const kept = c.add('a', 3);
    rounds[0].finish(new Error('gone'));
    for (const l of lost) await assert.rejects(l, /gone/);
    await soon();
    rounds[1].finish();
    assert.equal(await kept, 30);
  });

  it('never gives a caller the answer of another when a runner answers with too few', async () => {
    const c = new Coalescer<number, number>(async (_k, items) => items.slice(1), {
      perKey: 1,
      maxItems: 10,
    });
    for (const p of [c.add('a', 1), c.add('a', 2)])
      await assert.rejects(p, /a round of 2 was answered with 1/);
  });
});
