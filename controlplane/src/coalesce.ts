import { aboutTheData, inTheWay } from './dberrors';

/** Thrown to a caller whose item was not taken in, or waited too long: the work was not started and can be sent again. */
export class BusyError extends Error {}

interface Waiting<T, R> {
  item: T;
  weight: number;
  since: number;
  done: (r: R) => void;
  fail: (e: unknown) => void;
}

/**
 * Does work for many callers in one go. An item goes at once when nothing is running for its key; while rounds are running, the items that
 * arrive wait and go together in the next one. So nothing is ever delayed to fill a batch: batches form by themselves when there is load,
 * and grow with it.
 *
 * `run` gets the items of one round and answers with one result per item, in the same order. When it throws, every caller of that round
 * gets the error: a runner that can tell its items apart answers for each of them instead.
 */
export class Coalescer<T, R> {
  private queues = new Map<string, Waiting<T, R>[]>();
  private running = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly run: (key: string, items: T[]) => Promise<R[]>,
    private readonly o: {
      /** Rounds at once for one key. */
      perKey: number;
      /** Rounds at once over all keys (default: no limit of its own). */
      overall?: number;
      /** Most items, and most weight, in one round. A single item heavier than the limit goes alone. */
      maxItems: number;
      maxWeight?: number;
      /** An item that would wait behind one older than this is refused with a BusyError instead of joining the queue. */
      maxWaitMs?: number;
    },
  ) {}

  /** Items waiting for a round, over all keys. */
  get waiting(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  add(key: string, item: T, weight = 1): Promise<R> {
    return new Promise<R>((done, fail) => {
      const q = this.queues.get(key) ?? [];
      const now = Date.now();
      if (this.o.maxWaitMs && q.length && now - q[0].since > this.o.maxWaitMs) {
        fail(new BusyError('too much is waiting already'));
        return;
      }
      q.push({ item, weight, since: now, done, fail });
      this.queues.set(key, q);
      queueMicrotask(() => this.start(key)); // what is added in one go (the results of one request) goes in one round
    });
  }

  private start(key: string): void {
    const q = this.queues.get(key);
    if (!q?.length) return;
    if ((this.running.get(key) ?? 0) >= this.o.perKey) return;
    if (this.total >= (this.o.overall ?? Number.POSITIVE_INFINITY)) return;
    let n = 0;
    let weight = 0;
    while (n < q.length && n < this.o.maxItems) {
      weight += q[n].weight;
      if (n > 0 && weight > (this.o.maxWeight ?? Number.POSITIVE_INFINITY)) break;
      n++;
    }
    const round = q.splice(0, n);
    if (!q.length) this.queues.delete(key);
    else {
      // the key goes to the back, so one busy key cannot keep the others waiting for a free place
      this.queues.delete(key);
      this.queues.set(key, q);
    }
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    this.total++;
    void this.round(key, round).finally(() => {
      this.total--;
      const left = (this.running.get(key) ?? 1) - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
      for (const k of [...this.queues.keys()]) this.start(k);
    });
  }

  private async round(key: string, round: Waiting<T, R>[]): Promise<void> {
    try {
      const out = await this.run(
        key,
        round.map((w) => w.item),
      );
      if (out.length !== round.length)
        throw new Error(`a round of ${round.length} was answered with ${out.length} results`);
      round.forEach((w, i) => {
        w.done(out[i]);
      });
    } catch (e) {
      for (const w of round) w.fail(e);
    }
  }
}

/**
 * Writes items to the database all together, when that works. One that the database refuses must not take the others with it: they are halved
 * until it is alone, and `alone` says what becomes of it. An error that is not about the data (the database is gone, or full) is thrown: all of
 * them are then to be tried again.
 */
export async function inHalves<T, R>(
  items: T[],
  together: (some: T[]) => Promise<R[]>,
  alone: (item: T, why: string) => Promise<R>,
  again = true,
): Promise<R[]> {
  try {
    return await together(items);
  } catch (e) {
    if (inTheWay(e) && again) return inHalves(items, together, alone, false);
    if (!aboutTheData(e)) throw e;
    if (items.length === 1) return [await alone(items[0], (e as Error).message)];
    const half = items.length >> 1;
    return [
      ...(await inHalves(items.slice(0, half), together, alone)),
      ...(await inHalves(items.slice(half), together, alone)),
    ];
  }
}

/** Runs `fn` over `items`, at most `limit` at a time, and stops at the first failure. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && next < items.length) {
      const i = next++;
      try {
        await fn(items[i]);
      } catch (e) {
        failed ??= e ?? new Error('failed');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== null) throw failed;
}
