import type { FastifyReply } from 'fastify';

/**
 * A token bucket per key (an API token, an agent, a device, an address). It holds `perMinute`
 * tokens and refills at that rate, so short
 * bursts pass and a sustained flood is answered with 429 and Retry-After. In memory and per
 * replica: enough to stop a runaway script
 * or a brute-force attempt, not meant as a quota system. 0 turns a limit off.
 */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private sweeps = 0;
  constructor(
    readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): { ok: boolean; retryAfter: number } {
    if (this.perMinute <= 0) return { ok: true, retryAfter: 0 };
    const t = this.now(),
      rate = this.perMinute / 60_000;
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: t };
    b.tokens = Math.min(this.perMinute, b.tokens + (t - b.at) * rate);
    b.at = t;
    let ok = false;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      ok = true;
    }
    this.buckets.set(key, b);
    if (++this.sweeps % 2000 === 0)
      for (const [k, v] of this.buckets) if (t - v.at > 600_000) this.buckets.delete(k);
    return { ok, retryAfter: ok ? 0 : Math.max(1, Math.ceil((1 - b.tokens) / rate / 1000)) };
  }
  /** Puts back the token a call took, for a call that turned out not to be what the limit is for (a sign-in that was right). */
  refund(key: string): void {
    const b = this.buckets.get(key);
    if (b) b.tokens = Math.min(this.perMinute, b.tokens + 1);
  }
  get size(): number {
    return this.buckets.size;
  }
}

/** Replies 429 and returns true when the key is over its limit. */
export function limited(rl: RateLimiter, key: string, reply: FastifyReply): boolean {
  const r = rl.take(key);
  if (r.ok) return false;
  void reply
    .code(429)
    .header('retry-after', String(r.retryAfter))
    .send({ error: `too many requests: slow down and retry in ${r.retryAfter} s` });
  return true;
}
