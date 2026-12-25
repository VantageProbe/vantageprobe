import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fmtLatency, fmtLoss } from '../src/views';
import { networkCards, hasNetwork, networkNote } from '../src/pages.network';
import { destinationOf } from '../src/pages.runblocks';

const run = (data: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({
    uid: 'job-1',
    ts: new Date().toISOString(),
    agent_id: 'agent-a',
    target: 'https://shop.example.com/cart',
    extra: { data },
    ...over,
  }) as never;
const hop = (n: number, ip: string | null, o: Record<string, number> = {}) => ({
  hop: n,
  ip,
  loss_pct: 0,
  sent: 10,
  avg_ms: 0.138,
  best_ms: 0.1,
  worst_ms: 0.183,
  jitter_ms: 0.024,
  ...o,
});
const bits = (hops: unknown[], routes: unknown = {}) => ({ hops, routes }) as never;

describe('a network figure reads the same everywhere', () => {
  it('has one rule for latency: two decimals under a millisecond (no trailing zero), one under ten, whole milliseconds, then seconds', () => {
    assert.deepEqual(
      [0.138, 0.4, 2.55, 9.94, 10, 123.6, 999.4, 1701, 7139.6, 12500].map(fmtLatency),
      [
        '0.14 ms',
        '0.4 ms',
        '2.5 ms',
        '9.9 ms',
        '10 ms',
        '124 ms',
        '999 ms',
        '1.70 s',
        '7.14 s',
        '12.5 s',
      ],
    );
    assert.deepEqual([null, undefined, '', 'x', NaN].map(fmtLatency), ['–', '–', '–', '–', '–']);
  });

  it('shows a small loss that is not a whole number with its decimal, and larger ones whole', () => {
    assert.deepEqual([0, 10, 33.3, 0.4, 100, 12.7].map(fmtLoss), [
      '0%',
      '10%',
      '33%',
      '0.4%',
      '100%',
      '13%',
    ]);
    assert.equal(fmtLoss(null), '–');
  });

  it('puts the same string for a hop in the picture and in the table', () => {
    const html = String(
      networkCards(
        bits([
          hop(1, '192.0.2.1'),
          hop(2, '8.8.8.8', { avg_ms: 1701, loss_pct: 10, worst_ms: 7139.6, jitter_ms: 793 }),
        ]),
        run({}),
      ),
    );
    for (const s of [
      '0.14 ms',
      '0.1 ms',
      '0.18 ms',
      '0.02 ms',
      '1.70 s',
      '7.14 s',
      '793 ms',
      '10%',
    ]) {
      assert.ok(html.includes(s), `${s} is in the table`);
    }
    const spec = /data-spec="([^"]*)"/.exec(html)?.[1].replace(/&quot;/g, '"') ?? '';
    assert.ok(spec.includes('0.14 ms'), 'the picture says 0.14 ms too, not 0.1 ms');
    assert.ok(spec.includes('1.70 s'), 'and 1.70 s, not 1701 ms');
    assert.ok(!/(^|[^.\d])0 ms/.test(html), 'no hop is rounded to a bare 0 ms');
  });
});

describe('the network section of a run', () => {
  it('names the host, not the whole address, at the far end of a web check', () => {
    assert.equal(
      destinationOf({ target: 'https://shop.example.com/cart?x=1' }),
      'shop.example.com',
    );
    assert.equal(destinationOf({ target: 'http://192.0.2.1:8080/' }), '192.0.2.1:8080');
    assert.equal(destinationOf({ target: 'db.example.com:5432' }), 'db.example.com:5432');
    assert.equal(destinationOf({ target: '8.8.8.8' }), '8.8.8.8');
  });

  it('shows how the proxy answered in the same units, then the path to it, dated once', () => {
    const data = {
      proxy: {
        used: true,
        address: '127.0.0.1:46341',
        sent: 10,
        received: 9,
        loss_pct: 10,
        min_ms: 0.19,
        avg_ms: 0.31,
        max_ms: 0.46,
        jitter_ms: 0.08,
        hops: [hop(1, '127.0.0.1')],
      },
      path_target: '127.0.0.1',
      // (the proxy's own note too)
      path_note:
        'the check goes through the proxy 127.0.0.1:46341, so this is the path to the proxy.',
    };
    const html = String(networkCards(bits([]), run(data)));
    assert.match(html, /<h2>Proxy<\/h2>/);
    assert.match(html, /Probes<\/span>9 of 10 answered/);
    assert.match(html, /0\.19 \/ 0\.31 \/ 0\.46 ms/);
    assert.match(html, /<h2>Path to the proxy<\/h2>/);
    assert.equal(
      (html.match(/Measured <b>/g) ?? []).length,
      1,
      'the date is said once for the proxy and its path',
    );
    assert.match(html, /The check goes through the proxy/, 'the note starts with a capital');
    assert.doesNotMatch(
      html,
      /<h2>Network path<\/h2>/,
      'the path to the proxy is the path of this run',
    );
  });

  it('says so, on screen, when a path could not be measured', () => {
    const r = run({
      path_note:
        'the path could not be traced: mtr failed: Failed to resolve host: shop.example.com',
      path_target: 'shop.example.com',
    });
    assert.equal(hasNetwork({ hops: [] }, r), true);
    assert.equal(networkNote(r).startsWith('the path'), true);
    const html = String(networkCards(bits([]), r));
    assert.match(html, /<h2>Network path<\/h2>/);
    assert.match(html, /The path could not be traced: mtr failed/);
  });

  describe('that waits for its network path', () => {
    const PROXY = { used: true, address: 'px:3128' };
    const hops = [hop(1, '192.0.2.1'), hop(2, '203.0.113.9')];
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const cards = (path: unknown[], data: Record<string, unknown>, over: object = {}) => {
      const r = run(data, { path_pending: true, duration_ms: 800, ...over });
      assert.equal(hasNetwork({ hops: path }, r), true);
      return String(networkCards(bits(path), r));
    };
    const LOST =
      /never arrived\. The agent may have been stopped or cut off while it was being measured\./;

    it('says so, and names itself for the page to look again', () => {
      const html = cards([], {});
      assert.match(html, /<h2>Network path<\/h2>/);
      assert.match(html, /data-awaits="job-1"/);
      assert.match(
        html,
        /The network path of this run is still being measured\. This page shows it as soon as it is there\./,
      );
      assert.doesNotMatch(html, LOST);
    });

    it('says it once when the way to the proxy and its numbers are both to come', () => {
      const html = cards([], { proxy: PROXY });
      assert.match(html, /<h2>Proxy<\/h2>/);
      assert.match(html, /px:3128/);
      assert.doesNotMatch(html, /Probes|Loss/, 'nothing was measured yet');
      assert.equal(html.match(/still being measured/g)?.length, 1);
      assert.equal(html.match(/data-awaits/g)?.length, 1);
    });

    it('shows the path it has while the proxy is still being measured', () => {
      const html = cards(hops, { proxy: PROXY });
      assert.match(html, /203\.0\.113\.9/);
      assert.match(html, /data-awaits="job-1">The proxy is still being measured\./);
      assert.doesNotMatch(html, /The network path of this run/);
    });

    it('says after a few minutes that it never came, and is not waited for any more', () => {
      const late = { ts: ago(182) };
      assert.match(cards([], {}, late), LOST);
      assert.match(cards([], {}, late), /The network path of this run never arrived/);
      assert.match(
        cards(hops, { proxy: PROXY }, late),
        /The measurement of the proxy never arrived/,
      );
      assert.doesNotMatch(cards([], {}, late), /data-awaits|as soon as/);
      // the wait begins when the run is over, not when it began
      assert.match(cards([], {}, { ts: ago(182), duration_ms: 60_000 }), /still being measured/);
    });
  });

  it('says when a path was measured that the agent knew before the run, or traced after it', () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s));
    const of = (measured: number) =>
      String(
        networkCards(
          bits([hop(1, '192.0.2.1')]),
          run({ path_measured_at: at(measured).toISOString() }, { ts: at(0).toISOString() }),
        ),
      );
    assert.match(
      of(-200),
      /Measured <b><time [^>]*>2026-12-01 09:56:40 UTC<\/time><\/b>, 3 min before the run began, from <b>agent-a<\/b>\./,
    );
    assert.match(
      of(45),
      /Measured <b><time [^>]*>2026-12-01 10:00:45 UTC<\/time><\/b>, 45 s after the run began/,
    );
  });

  it('keeps the reason when no proxy was in effect, and shows nothing for a check with no network data', () => {
    const none = String(
      networkCards(
        bits([]),
        run({ proxy: { used: false, reason: 'no proxy is in effect for this check' } }),
      ),
    );
    assert.match(none, /no proxy is in effect for this check/);
    assert.equal(String(networkCards(bits([]), run({}))), '');
    assert.equal(hasNetwork({ hops: [] }, run({})), false);
  });
});
