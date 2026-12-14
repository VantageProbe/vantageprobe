import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { buildGraph, type GraphRoute } from '../src/pathgraph';
import { hopSpec } from '../src/pathspec';
import { summariseRoutes } from '../src/routehistory';

const none = () => undefined;
const route = (ips: (string | null)[], count: number, reached = true): GraphRoute => ({
  ips,
  count,
  reached,
});
const edge = (g: NonNullable<ReturnType<typeof buildGraph>>, from: string, to: string) =>
  g.edges.find(
    (e) =>
      g.nodes.find((n) => n.id === e.from)?.sub.startsWith(from) &&
      g.nodes.find((n) => n.id === e.to)?.sub.startsWith(to),
  );

describe('the path graph', () => {
  it('has nothing to draw for a single route', () => {
    assert.equal(buildGraph([route(['a', 'b'], 4)], [1, 2], 'agent', 'dest', none, 'flows'), null);
  });

  it('joins only the routers that really follow each other, and splits and rejoins the traffic', () => {
    const g = buildGraph(
      [route(['g', 'x', 'd'], 3), route(['g', 'y', 'd'], 1)],
      [1, 2, 3],
      'agent',
      'shop.example.com',
      none,
      'flows',
    )!;
    assert.deepEqual(g.cols, ['start', 'hop 1', 'hop 2', 'hop 3']);
    assert.equal(g.total, 4);
    assert.equal(g.rows, 2, 'two routers share the second position');
    assert.equal(edge(g, 'g', 'x')!.count, 3);
    assert.equal(edge(g, 'g', 'y')!.count, 1);
    assert.equal(edge(g, 'x', 'd')!.count, 3);
    assert.equal(edge(g, 'y', 'd')!.count, 1);
    assert.equal(edge(g, 'x', 'y'), undefined, 'routers beside each other are not joined');
    const dest = g.nodes.filter((n) => n.kind === 'dest');
    assert.equal(dest.length, 1, 'the routes meet at one destination');
    assert.equal(dest[0].title, 'shop.example.com');
    assert.equal(dest[0].count, 4);
  });

  it('draws a branch that stops short in red, and not the shared links that also carry the flows that arrive', () => {
    const g = buildGraph(
      [route(['g', 'x', 'd'], 3), route(['g', 'z', null], 1, false)],
      [1, 2, 3],
      'agent',
      'dest',
      none,
      'flows',
    )!;
    assert.equal(edge(g, 'g', 'x')!.state, 'ok');
    assert.equal(edge(g, 'x', 'd')!.state, 'ok');
    assert.equal(edge(g, 'g', 'z')!.state, 'bad');
    const stop = g.nodes.find((n) => n.sub.startsWith('z'))!;
    assert.equal(stop.state, 'bad');
    assert.ok(stop.detail.some(([k, v]) => k === 'Stops here' && /1 of 4 flows/.test(v)));
    assert.equal(g.nodes.filter((n) => n.state === 'bad').length, 1, 'only where it stops');
  });

  it('names a router that is alone at its hop by its owner, and routers that share a hop by their address', () => {
    const owner = (ip: string) => ({
      org: 'GOOGLE - Google LLC',
      asn: 15169,
      avg_ms: ip === '8.8.4.4' ? 9 : 5,
    });
    const alone = buildGraph(
      [route(['10.0.0.1', '8.8.8.8', 'd'], 2)],
      [1, 2, 3],
      'agent',
      'dest',
      owner,
      'runs',
    );
    assert.equal(alone, null, 'one route has no graph to draw');
    const g = buildGraph(
      [
        route(['10.0.0.1', '8.8.8.8', '9.9.9.9', 'd'], 2),
        route(['10.0.0.1', '8.8.4.4', '9.9.9.9', 'd'], 2),
      ],
      [1, 2, 3, 4],
      'agent',
      'dest',
      (ip) => (ip === '10.0.0.1' ? { org: 'private' } : owner(ip)),
      'runs',
    )!;
    assert.deepEqual(
      g.nodes
        .filter((n) => n.col === 2)
        .map((n) => n.title)
        .sort(),
      ['8.8.4.4', '8.8.8.8'],
    );
    assert.equal(
      g.nodes.find((n) => n.col === 3)!.title,
      'Google',
      'a router alone at its hop is named by its owner',
    );
  });

  it('draws the end of the path amber, not red, when no route arrives: the destination may only be ignoring the probes', () => {
    const g = buildGraph(
      [route(['g', 'x', null], 2, false), route(['g', 'y', null], 2, false)],
      [1, 2, 3],
      'agent',
      'dest',
      none,
      'runs',
    )!;
    assert.equal(g.nodes.filter((n) => n.state === 'bad').length, 0, 'nothing is called lost');
    assert.equal(edge(g, 'g', 'x')!.state, 'warn');
    const last = g.nodes.find((n) => n.sub.startsWith('x'))!;
    assert.equal(last.state, 'warn');
    assert.ok(
      last.detail.some(([k, v]) => k === 'Last to answer' && /ignoring the probes/.test(v)),
    );
  });

  it('folds silent stretches shared by every route into one node that says which hops it covers', () => {
    const g = buildGraph(
      [route(['g', null, null, 'x', 'd'], 2), route(['g', null, null, 'y', 'd'], 2)],
      [1, 2, 3, 4, 5],
      'agent',
      'dest',
      none,
      'flows',
    )!;
    assert.deepEqual(g.cols, ['start', 'hop 1', 'hops 2–3', 'hop 4', 'hop 5']);
    const silent = g.nodes.filter((n) => n.kind === 'silent');
    assert.equal(silent.length, 1);
    assert.equal(silent[0].title, '2 silent routers');
  });

  it('says what each router is and how much of the traffic goes through it', () => {
    const g = buildGraph(
      [route(['10.0.0.1', '1.1.1.1', 'd'], 3), route(['10.0.0.1', '2.2.2.2', 'd'], 1)],
      [1, 2, 3],
      'agent',
      'dest',
      (ip) =>
        ip === '10.0.0.1'
          ? { org: 'private' }
          : ip === '1.1.1.1'
            ? { org: 'Example Transit', asn: 64500, rdns: 'ae1.example.net', avg_ms: 12.4 }
            : undefined,
      'flows',
    )!;
    const first = g.nodes.find((n) => n.col === 1)!;
    assert.equal(first.title, 'Gateway');
    const transit = g.nodes.find((n) => n.sub.startsWith('1.1.1.1'))!;
    // two routers share this hop, so their names would read the same: each is named by what is its own
    assert.equal(transit.title, 'ae1.example');
    assert.equal(transit.sub, '1.1.1.1 · AS64500');
    assert.equal(transit.owner, 'Example Transit');
    assert.equal(g.nodes.find((n) => n.sub.startsWith('2.2.2.2'))!.title, '2.2.2.2');
    const get = (k: string) => transit.detail.find(([a]) => a === k)?.[1];
    assert.equal(get('Reverse DNS'), 'ae1.example.net');
    assert.equal(get('Latency'), '12 ms');
    assert.equal(get('Carries'), '3 of 4 flows (75%)');
  });

  it('lists the routes by the hops they took, so the picture has a text equivalent', () => {
    const g = buildGraph(
      [route(['a', 'b'], 2), route(['a', 'c'], 1)],
      [1, 2],
      'agent',
      'dest',
      none,
      'flows',
    )!;
    assert.deepEqual(
      g.routes.map((r) => [r.count, r.via]),
      [
        [2, '1: a → 2: b'],
        [1, '1: a → 2: c'],
      ],
    );
  });

  it('is part of the path spec when the flows of a run took different routes, and left out when they did not', () => {
    const hops = ['a', 'b', 'd'].map((ip, i) => ({
      hop: i + 1,
      ip,
      loss_pct: 0,
      avg_ms: i + 1,
    }));
    const mp = (diverged: boolean) => ({
      flows: 4,
      failed: 0,
      broken: 0,
      diverged,
      paths: [
        { flows: 3, ips: ['a', 'b', 'd'], reached: true, loss_pct: 0, avg_ms: 3 },
        { flows: 1, ips: ['a', 'c', 'd'], reached: true, loss_pct: 0, avg_ms: 4 },
      ],
    });
    assert.ok(hopSpec(hops as never, 'agent', 'dest', mp(true)).graph);
    assert.equal(hopSpec(hops as never, 'agent', 'dest', mp(false)).graph, undefined);
    assert.equal(hopSpec(hops as never, 'agent', 'dest').graph, undefined);
  });

  it('draws the routes of recent runs when they differ, with runs as the unit', () => {
    const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m));
    const run = (m: number, ips: string[]) => ({
      ts: at(m),
      hops: ips.map((ip, i) => ({ hop: i + 1, ip })),
    });
    const seen = summariseRoutes([
      run(0, ['a', 'b', 'd']),
      run(1, ['a', 'b', 'd']),
      run(2, ['a', 'c', 'd']),
    ])!;
    assert.deepEqual(
      seen.paths.map((p) => p.runs),
      [2, 1],
      'most used first',
    );
    const hops = ['a', 'b', 'd'].map((ip, i) => ({ hop: i + 1, ip, loss_pct: 0, avg_ms: i + 1 }));
    const g = hopSpec(hops as never, 'agent', 'dest', undefined, undefined, seen).graph!;
    assert.equal(g.unit, 'runs');
    assert.equal(g.total, 3);
    const same = summariseRoutes([run(0, ['a', 'b', 'd']), run(1, ['a', 'b', 'd'])])!;
    assert.equal(
      hopSpec(hops as never, 'agent', 'dest', undefined, undefined, same).graph,
      undefined,
    );
  });
});
