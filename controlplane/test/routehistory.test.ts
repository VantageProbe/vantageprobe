import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { summariseRoutes, type RunHops } from '../src/routehistory';
import { hopTable } from '../src/pages.runblocks';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute));
const run = (minute: number, ips: (string | null)[]): RunHops => ({
  ts: at(minute),
  hops: ips.map((ip, i) => ({ hop: i + 1, ip })),
});

describe('the routes seen across several runs', () => {
  it('has nothing to say without runs that have hops', () => {
    assert.equal(summariseRoutes([]), null);
    assert.equal(summariseRoutes([{ ts: at(0), hops: [] }]), null);
  });

  it('a route that never changes is one router at each position', () => {
    const s = summariseRoutes([
      run(0, ['10.0.0.1', '10.0.0.2']),
      run(1, ['10.0.0.1', '10.0.0.2']),
      run(2, ['10.0.0.1', '10.0.0.2']),
    ])!;
    assert.equal(s.runs, 3);
    assert.deepEqual(
      s.hops.map((h) => [h.hop, h.routers.length, h.varies]),
      [
        [1, 1, false],
        [2, 1, false],
      ],
    );
    assert.equal(s.hops[0].routers[0].seen, 3);
    assert.deepEqual([s.changes, s.lastChange], [0, null]);
  });

  it('two routers at the same position are one hop with two nodes, with how often each answered', () => {
    const s = summariseRoutes([
      run(0, ['10.0.0.1', '198.51.100.1', '203.0.113.9']),
      run(1, ['10.0.0.1', '198.51.100.2', '203.0.113.9']),
      run(2, ['10.0.0.1', '198.51.100.1', '203.0.113.9']),
    ])!;
    const second = s.hops[1];
    assert.equal(second.hop, 2);
    assert.equal(second.varies, true);
    assert.deepEqual(
      second.routers.map((r) => [r.ip, r.seen]),
      [
        ['198.51.100.1', 2],
        ['198.51.100.2', 1],
      ],
      'the one that answered most comes first',
    );
    assert.equal(s.hops[0].varies, false);
    assert.equal(s.hops[2].varies, false);
  });

  it('says when each router was first and last seen, and counts the changes of route', () => {
    const s = summariseRoutes([
      run(0, ['a', 'b']),
      run(5, ['a', 'c']),
      run(10, ['a', 'c']),
      run(15, ['a', 'b']),
    ])!;
    const b = s.hops[1].routers.find((r) => r.ip === 'b')!;
    assert.deepEqual([b.first.getTime(), b.last.getTime()], [at(0).getTime(), at(15).getTime()]);
    assert.equal(s.changes, 2, 'b to c, and back');
    assert.equal(s.lastChange?.getTime(), at(15).getTime());
    assert.deepEqual([s.from.getTime(), s.to.getTime()], [at(0).getTime(), at(15).getTime()]);
  });

  it('reads the runs in the order they happened, whatever order they come in', () => {
    const s = summariseRoutes([run(10, ['a', 'c']), run(0, ['a', 'b'])])!;
    assert.equal(s.from.getTime(), at(0).getTime());
    assert.equal(s.changes, 1);
    assert.equal(s.lastChange?.getTime(), at(10).getTime());
  });

  it('a position that sometimes does not answer is not a different route', () => {
    const s = summariseRoutes([
      run(0, ['a', 'b', 'c']),
      run(1, ['a', null, 'c']),
      run(2, ['a', 'b', 'c']),
    ])!;
    const second = s.hops[1];
    assert.equal(second.varies, false, 'one address and a silence is not two routes');
    assert.deepEqual(
      second.routers.map((r) => [r.ip, r.seen]),
      [
        ['b', 2],
        [null, 1],
      ],
    );
  });

  it('fills in who owns a router from any run that knew', () => {
    const s = summariseRoutes([
      { ts: at(0), hops: [{ hop: 1, ip: 'a' }] },
      {
        ts: at(1),
        hops: [{ hop: 1, ip: 'a', org: 'EXAMPLE-NET', asn: 64500, rdns: 'edge.example.net' }],
      },
    ])!;
    assert.deepEqual(
      [s.hops[0].routers[0].org, s.hops[0].routers[0].asn, s.hops[0].routers[0].rdns],
      ['EXAMPLE-NET', 64500, 'edge.example.net'],
    );
  });

  it('a route of a different length is a change, and the extra position is its own hop', () => {
    const s = summariseRoutes([run(0, ['a', 'b']), run(1, ['a', 'b', 'c'])])!;
    assert.equal(s.changes, 1);
    assert.deepEqual(
      s.hops.map((h) => [h.hop, h.routers[0].seen]),
      [
        [1, 2],
        [2, 2],
        [3, 1],
      ],
    );
  });
});

const utc = (m: number) => new Date(Date.UTC(2026, 10, 30, 20, m));
const google = (hop: number, ip: string) => ({ hop, ip, asn: 15169, org: 'GOOGLE', rdns: null });
const runIn = (m: number, ...ips: string[]): RunHops => ({
  ts: utc(m),
  hops: [
    { hop: 1, ip: '172.18.0.1', asn: null, org: 'private', rdns: null },
    ...ips.map((ip, i) => google(i + 2, ip)),
  ],
});

describe('what the recent runs say about the route', () => {
  it('does not call equal routes inside one network a change of the path', () => {
    // each run was sent through other routers of the same network: the load is shared, the path through the networks is the same
    const s = summariseRoutes([
      runIn(1, '142.250.1.1', '216.239.1.1'),
      runIn(2, '142.250.2.2', '216.239.2.2'),
      runIn(3, '142.250.3.3', '216.239.1.1'),
      runIn(4, '142.250.1.1', '216.239.3.3'),
    ])!;
    assert.equal(s.networkChanges, 0, 'the path through the networks did not change');
    assert.equal(s.networkPaths, 1);
    assert.ok(s.changes >= 3, 'the routers did differ from run to run');
    assert.equal(s.lastNetworkChange, null);
  });

  it('does call it a change when the networks crossed are others', () => {
    const other = (m: number): RunHops => ({
      ts: utc(m),
      hops: [
        { hop: 1, ip: '172.18.0.1', asn: null, org: 'private', rdns: null },
        { hop: 2, ip: '23.210.59.1', asn: 20940, org: 'AKAMAI', rdns: null },
        { hop: 3, ip: '104.69.1.1', asn: 20940, org: 'AKAMAI', rdns: null },
      ],
    });
    const s = summariseRoutes([
      runIn(1, '142.250.1.1'),
      runIn(2, '142.250.2.2'),
      other(3),
      other(4),
    ])!;
    assert.equal(s.networkChanges, 1);
    assert.equal(s.networkPaths, 2);
    assert.deepEqual(s.lastNetworkChange, utc(3));
  });
});

describe('the table of hops', () => {
  const alt = (ip: string, flows: number, avg: number) => ({
    ip,
    flows,
    loss_pct: 0,
    avg_ms: avg,
    asn: 15169,
    org: 'GOOGLE',
  });
  const row = (o: Record<string, unknown>) => ({
    hop: 2,
    ip: '142.250.213.86',
    loss_pct: 0,
    avg_ms: 10,
    best_ms: 9,
    worst_ms: 11,
    jitter_ms: 0.5,
    asn: 15169,
    org: 'GOOGLE',
    rdns: null,
    verdict: null,
    ...o,
  });

  it('says how many routers answered at a hop and shows how far apart they were, not one router’s numbers', () => {
    const html = String(
      hopTable([
        row({ alts: [alt('142.250.213.37', 2, 25), alt('142.250.213.86', 1, 10)] }),
      ] as never),
    );
    assert.match(html, /2 routers/);
    assert.match(html, /10 ms – 25 ms/, 'the spread, not the latency of the router seen least');
    assert.match(html, /142\.250\.213\.37/, 'each router still has its own row');
  });

  it('shows a hop answered by one router as it always was', () => {
    const html = String(hopTable([row({})] as never));
    assert.match(html, /142\.250\.213\.86/);
    assert.doesNotMatch(html, /routers/);
  });
});

describe('the destination’s loss over the runs', () => {
  const lossy = (m: number, loss: number | null): RunHops => ({
    ...runIn(m, '142.250.1.1'),
    destLoss: loss,
  });

  it('averages what the runs say, and counts the runs that lost anything', () => {
    const s = summariseRoutes([lossy(1, 0), lossy(2, 0), lossy(3, 20), lossy(4, 0), lossy(5, 20)])!;
    assert.deepEqual(s.destLoss, { runs: 5, withLoss: 2, avg: 8 });
  });

  it('leaves out the runs whose destination never answered: that is not loss', () => {
    const silent = (m: number): RunHops => ({
      ts: utc(m),
      destLoss: 100,
      hops: [
        { hop: 1, ip: '10.0.0.1', asn: null, org: 'private', rdns: null },
        { hop: 2, ip: null, asn: null, org: null, rdns: null },
      ],
    });
    assert.equal(summariseRoutes([silent(1), silent(2), silent(3)])!.destLoss, null);
    const mixed = summariseRoutes([silent(1), lossy(2, 10), lossy(3, 0)])!;
    assert.deepEqual(mixed.destLoss, { runs: 2, withLoss: 1, avg: 5 });
  });

  it('leaves out the runs that do not say, and says nothing when none does', () => {
    const some = summariseRoutes([lossy(1, null), lossy(2, 10), lossy(3, 0)])!;
    assert.deepEqual(some.destLoss, { runs: 2, withLoss: 1, avg: 5 });
    assert.equal(summariseRoutes([lossy(1, null), lossy(2, null)])!.destLoss, null);
  });
});

describe('the table of hops, more', () => {
  const row = (
    hop: number,
    ip: string | null,
    avg: number,
    extra: Record<string, unknown> = {},
  ) => ({
    hop,
    ip,
    loss_pct: 0,
    avg_ms: avg,
    best_ms: avg,
    worst_ms: avg,
    jitter_ms: 0.5,
    asn: null,
    org: null,
    rdns: null,
    verdict: null,
    ...extra,
  });

  it('has a Verdict column only when some hop has something to say', () => {
    const quiet = String(
      hopTable([
        row(1, '10.0.0.1', 1),
        row(2, '192.0.2.1', 9),
        row(3, '198.51.100.1', 10),
      ] as never),
    );
    assert.doesNotMatch(quiet, /<th>Verdict<\/th>/);
    const said = String(
      hopTable([
        row(1, '10.0.0.1', 1),
        row(2, '192.0.2.1', 9, { loss_pct: 40, verdict: 'ignored' }),
        row(3, '198.51.100.1', 10),
      ] as never),
    );
    assert.match(said, /<th>Verdict<\/th>/);
    assert.match(said, /rate-limited/i);
    assert.equal(
      (said.match(/<td>/g) ?? []).length + (said.match(/<td><\/td>/g) ?? []).length >= 3,
      true,
    );
  });

  it('cuts a long reverse DNS name and keeps the whole of it for hover', () => {
    const long = 'ae11.r01.sto01.ien.netarch.example-network.net';
    const html = String(hopTable([row(1, '192.0.2.1', 9, { rdns: long })] as never));
    assert.match(html, new RegExp(`title="${long}"`));
    assert.match(html, /text-overflow:ellipsis/);
  });

  it('marks a router that answered at an earlier hop too', () => {
    const html = String(
      hopTable([
        row(1, '10.0.0.1', 1),
        row(2, '192.0.2.12', 9),
        row(3, '198.51.100.1', 20),
        row(4, '192.0.2.12', 22),
      ] as never),
    );
    assert.match(html, /also hop 2/);
    assert.equal((html.match(/also hop/g) ?? []).length, 1, 'only the second answer is marked');
  });

  it('says a router is slow to answer when the routers after it answer much faster, and not otherwise', () => {
    const slow = String(
      hopTable([
        row(1, '10.0.0.1', 1),
        row(2, '192.0.2.1', 25),
        row(3, '198.51.100.1', 9),
        row(4, '198.51.100.2', 11),
      ] as never),
    );
    assert.match(slow, /slow to answer/);
    assert.equal((slow.match(/>slow to answer</g) ?? []).length, 1, 'said once, on its own row');
    const steady = String(
      hopTable([
        row(1, '10.0.0.1', 1),
        row(2, '192.0.2.1', 9),
        row(3, '198.51.100.1', 10),
        row(4, '198.51.100.2', 11),
      ] as never),
    );
    assert.doesNotMatch(steady, /slow to answer/);
  });
});
