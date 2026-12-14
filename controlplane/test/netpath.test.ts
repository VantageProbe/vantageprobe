import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeBranches,
  analyzePath,
  cleanName,
  parseAlts,
  parseMtu,
  parseMultipath,
  pathSignature,
  type Hop,
} from '../src/netpath';
import { cymruName, isPrivate } from '../src/ipinfo';
import { providerFor } from '../src/providers';

const h = (hop: number, ip: string | null, loss: number, extra: Partial<Hop> = {}): Hop => ({
  hop,
  ip,
  loss_pct: loss,
  ...extra,
});

describe('analyzePath', () => {
  it('ignores loss on a router that only rate-limits ICMP (later hops are clean)', () => {
    const a = analyzePath([
      h(1, '10.0.0.1', 0),
      h(2, '203.0.113.1', 40),
      h(3, '198.51.100.7', 0),
      h(4, '8.8.8.8', 0),
    ]);
    assert.deepEqual(a.verdicts, ['ok', 'ignored', 'ok', 'ok']);
    assert.equal(a.failed, false);
    assert.equal(a.problemHop, null);
    assert.match(a.summary, /rate limiting/);
  });

  it('does not blame a router when the destination never answered: that cannot be told from rate limiting', () => {
    // as seen from a cloud VM towards another: the last routers drop some probes, and the destination ignores them all
    const a = analyzePath([
      h(1, '172.18.0.1', 0),
      h(2, '203.0.113.1', 80),
      h(3, '198.51.100.7', 20),
      h(4, '198.51.100.9', 40),
      h(5, '198.51.100.11', 40),
      h(6, null, 100),
    ]);
    assert.ok(!a.verdicts.includes('problem'), 'no router is called a problem');
    assert.deepEqual(a.verdicts, ['ok', 'ignored', 'ignored', 'ignored', 'ignored', 'ok']);
    assert.equal(a.reached, false);
  });

  it('flags loss that starts at a hop and continues to the destination', () => {
    const a = analyzePath([
      h(1, '10.0.0.1', 0),
      h(2, '203.0.113.1', 40),
      h(3, '198.51.100.7', 35),
      h(4, '8.8.8.8', 30),
    ]);
    assert.deepEqual(a.verdicts, ['ok', 'problem', 'problem', 'problem']);
    assert.equal(a.failed, true);
    assert.equal(a.problemHop, 2);
    assert.equal(a.destLossPct, 30);
  });

  it('tolerates silent hops in the middle when judging persistence', () => {
    const a = analyzePath([
      h(1, '10.0.0.1', 0),
      h(2, '203.0.113.1', 50),
      h(3, null, 100),
      h(4, '8.8.8.8', 45),
    ]);
    assert.equal(a.verdicts[1], 'problem');
    assert.equal(a.failed, true);
  });

  it('fails when the destination is not reached', () => {
    const a = analyzePath([h(1, '10.0.0.1', 0), h(2, '203.0.113.1', 0), h(3, null, 100)]);
    assert.equal(a.reached, false);
    assert.equal(a.failed, true);
    assert.match(a.summary, /not reached/);
  });

  it('respects a custom threshold', () => {
    const hops = [h(1, '10.0.0.1', 0), h(2, '8.8.8.8', 8)];
    assert.equal(analyzePath(hops, 20).failed, false);
    assert.equal(analyzePath(hops, 5).failed, true);
  });

  it('handles an empty result', () => {
    assert.equal(analyzePath([]).failed, true);
  });
});

describe('pathSignature', () => {
  it('is stable across ECMP changes inside one AS and changes when the AS path changes', () => {
    const a = [
      h(1, '10.0.0.1', 0, { org: 'private' }),
      h(2, '203.0.113.1', 0, { asn: 64500 }),
      h(3, '203.0.113.2', 0, { asn: 64500 }),
      h(4, '8.8.8.8', 0, { asn: 15169 }),
    ];
    const b = [
      h(1, '10.0.0.1', 0, { org: 'private' }),
      h(2, '203.0.113.9', 0, { asn: 64500 }),
      h(3, '8.8.8.8', 0, { asn: 15169 }),
    ];
    const c = [
      h(1, '10.0.0.1', 0, { org: 'private' }),
      h(2, '198.51.100.7', 0, { asn: 64501 }),
      h(3, '8.8.8.8', 0, { asn: 15169 }),
    ];
    assert.equal(pathSignature(a), pathSignature(b));
    assert.notEqual(pathSignature(a), pathSignature(c));
  });
});

describe('ip helpers', () => {
  it('detects private and CGNAT addresses', () => {
    for (const ip of [
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.1',
      '192.168.0.9',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.1.1',
      'fd00::1',
      '::1',
    ])
      assert.equal(isPrivate(ip), true, ip);
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:4860:4860::8888'])
      assert.equal(isPrivate(ip), false, ip);
  });
  it('builds Team Cymru lookup names', () => {
    assert.equal(cymruName('8.8.4.4'), '4.4.8.8.origin.asn.cymru.com');
    assert.equal(
      cymruName('2001:db8::1'),
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.origin6.asn.cymru.com',
    );
  });
});

describe('providerFor', () => {
  it('labels CDNs, trackers and the origin', () => {
    assert.equal(providerFor('d1234.cloudfront.net', 'shop.example.com'), 'Amazon CloudFront');
    assert.equal(providerFor('www.googletagmanager.com', 'shop.example.com'), 'Google');
    assert.equal(providerFor('cdn.cookielaw.org', 'shop.example.com'), 'OneTrust');
    assert.equal(providerFor('static.example.com', 'shop.example.com'), 'Origin');
    assert.equal(providerFor('widgets.example.net', 'shop.example.com'), 'Other third party');
  });
});

describe('multi-flow traces', () => {
  const route = (ips: (string | null)[], flows: number, reached: boolean) => ({
    flows,
    ips,
    reached,
    loss_pct: 0,
    avg_ms: 5,
  });

  it('cleans what an agent reports about alternatives', () => {
    assert.equal(parseAlts(undefined), undefined);
    assert.equal(parseAlts('x'), undefined);
    assert.equal(
      parseAlts([{ ip: '10.0.0.1', flows: 3 }]),
      undefined,
      'one router is not an alternative',
    );
    const a = parseAlts([
      { ip: '10.0.0.1', flows: 99, loss_pct: -5, avg_ms: 'x' },
      { ip: '10.0.0.2', flows: 1 },
      { ip: 7 },
      null,
      { ip: 'y'.repeat(100), flows: 1 },
    ])!;
    assert.deepEqual(
      a.map((x) => [x.ip, x.flows, x.loss_pct, x.avg_ms]),
      [
        ['10.0.0.1', 16, 0, 0],
        ['10.0.0.2', 1, 0, 0],
      ],
    );
    assert.equal(
      parseAlts(Array.from({ length: 50 }, (_, i) => ({ ip: `10.0.0.${i}`, flows: 1 })))!.length,
      16,
    );
  });

  it('works out the totals itself instead of believing the agent', () => {
    assert.equal(parseMultipath(null), undefined);
    assert.equal(parseMultipath({ paths: [] }), undefined);
    assert.equal(parseMultipath({ paths: 'x' }), undefined);
    const m = parseMultipath({
      flows: 1,
      broken: 0,
      diverged: false,
      failed: 2,
      paths: [
        route(['a', null, 'b'], 3, true),
        route(['a', 'c', null], 1, false),
        { nonsense: true },
      ],
    })!;
    assert.equal(m.flows, 4);
    assert.equal(m.broken, 1);
    assert.equal(m.diverged, true);
    assert.equal(m.failed, 2);
    assert.equal(m.paths.length, 2);
    assert.equal(
      parseMultipath({ paths: [route(['a'], 2, false), route(['b'], 1, false)] })!.broken,
      0,
      'when no route arrives the whole path is down, which is not a branch problem',
    );
  });

  it('finds where the failing routes leave the working ones', () => {
    const hops = [{ hop: 1 }, { hop: 2 }, { hop: 3 }, { hop: 4 }];
    const mp = parseMultipath({
      paths: [
        route(['10.0.0.1', '203.0.113.1', '203.0.113.5', '198.51.100.7'], 3, true),
        route(['10.0.0.1', '203.0.113.1', '203.0.113.6', null], 2, false),
      ],
    })!;
    const a = analyzeBranches(mp, hops);
    assert.deepEqual([a.broken, a.flows, a.leaveHop, a.via], [2, 5, 3, '203.0.113.6']);
    assert.equal(
      a.summary,
      '2 of 5 paths do not reach the destination. They leave the working paths at hop 3, through 203.0.113.6.',
    );
    assert.equal(analyzeBranches(undefined, hops).summary, null);
    assert.equal(
      analyzeBranches(
        parseMultipath({ paths: [route(['10.0.0.1'], 2, true), route(['10.0.0.2'], 1, true)] }),
        hops,
      ).summary,
      null,
    );
  });
});

describe('path MTU readings', () => {
  it('keeps a sensible size, and says when the agent could not measure', () => {
    assert.deepEqual(parseMtu({ bytes: 1400, probes: 11, silent: true, hint: 1400 }), {
      bytes: 1400,
      probes: 11,
      silent: true,
      hint: 1400,
    });
    assert.deepEqual(parseMtu({ bytes: 1500, probes: 2 }), {
      bytes: 1500,
      probes: 2,
      silent: false,
    });
    assert.deepEqual(parseMtu({ error: 'ping is not installed on this agent' }), {
      bytes: null,
      probes: 0,
      silent: false,
      error: 'ping is not installed on this agent',
    });
  });
  it('drops what makes no sense', () => {
    for (const v of [
      undefined,
      null,
      'x',
      {},
      { bytes: 12 },
      { bytes: 99999 },
      { bytes: 'big' },
      { bytes: 1.5 },
    ])
      assert.equal(parseMtu(v), undefined, JSON.stringify(v));
    assert.equal(parseMtu({ bytes: 1400, hint: 5 })!.hint, undefined);
    assert.equal(parseMtu({ error: 'x'.repeat(1000) })!.error!.length, 300);
    assert.equal(
      parseMtu({ bytes: 99999, error: 'no' })!.bytes,
      null,
      'a size that cannot be right is not shown next to an error',
    );
  });
});

describe('the rule that fails a path', () => {
  const ping = (loss: number) => h(3, '198.51.100.7', loss);

  it('fails at exactly the threshold, not just above it', () => {
    const at = analyzePath([h(1, '10.0.0.1', 0), h(2, '203.0.113.1', 0), ping(20)]);
    assert.equal(at.failed, true);
    assert.equal(at.summary, '20% loss at the destination, starting at hop 3');
    const below = analyzePath([h(1, '10.0.0.1', 0), h(2, '203.0.113.1', 0), ping(19.9)]);
    assert.equal(below.failed, false);
    assert.equal(below.summary, 'path healthy');
    assert.equal(below.problemHop, null);
  });

  it('follows a threshold that is not the default', () => {
    const hops = [h(1, '10.0.0.1', 0), ping(5)];
    assert.equal(analyzePath(hops, 5).failed, true);
    assert.equal(analyzePath(hops, 5.1).failed, false);
    assert.equal(analyzePath(hops).failed, false, 'the default is 20');
  });

  it('counts a destination as reached when it answered at all, however much it lost', () => {
    const lossy = analyzePath([h(1, '10.0.0.1', 0), ping(99)]);
    assert.equal(lossy.reached, true);
    assert.equal(lossy.failed, true);
    assert.equal(lossy.summary, '99% loss at the destination, starting at hop 3');
    const silent = analyzePath([h(1, '10.0.0.1', 0), ping(100)]);
    assert.equal(silent.reached, false, 'an address that answered nothing was not reached');
    assert.equal(silent.summary, 'destination not reached');
    assert.equal(silent.destLossPct, 100);
    assert.equal(silent.problemHop, 3, 'the hop that stopped answering is where the path fails');
    const noAddress = analyzePath([h(1, '10.0.0.1', 0), h(2, null, 0)]);
    assert.equal(noAddress.reached, false, 'a hop with no address is not a destination');
    assert.equal(noAddress.failed, true);
  });

  it('says nothing about hops when it has no hops', () => {
    const a = analyzePath([]);
    assert.deepEqual(a, {
      verdicts: [],
      destLossPct: 100,
      reached: false,
      problemHop: null,
      failed: true,
      summary: 'no hops returned',
    });
  });

  it('judges a router by its own loss against the threshold, and by what follows against half of it', () => {
    const run = (router: number, destination: number) =>
      analyzePath(
        [h(1, '10.0.0.1', 0), h(2, '203.0.113.1', router), h(3, '198.51.100.7', destination)],
        20,
      ).verdicts[1];
    assert.equal(run(19.9, 50), 'ok', 'below the threshold a router is not looked at');
    assert.equal(run(20, 50), 'problem', 'at the threshold it is');
    assert.equal(
      run(20, 10),
      'problem',
      'loss that continues at half the threshold or more still counts as continuing',
    );
    assert.equal(run(20, 9.9), 'ignored', 'loss that does not continue is rate limiting');
    assert.equal(run(100, 0), 'ignored');
  });

  it('judges a router by the hops after it only, not by the hops before it', () => {
    const a = analyzePath([
      h(1, '10.0.0.1', 90), // lossy and followed by a clean destination: rate limiting
      h(2, '203.0.113.1', 0),
      h(3, '198.51.100.7', 0),
    ]);
    assert.deepEqual(a.verdicts, ['ignored', 'ok', 'ok']);
    // the destination is judged like any hop, and nothing follows it, so loss there always counts as continuing
    const b = analyzePath([h(1, '10.0.0.1', 0), h(2, '203.0.113.1', 0), ping(60)]);
    assert.deepEqual(b.verdicts, ['ok', 'ok', 'problem']);
    assert.equal(b.problemHop, 3);
  });

  it('names the hop where loss starts by its number, which is the destination when no router shows it', () => {
    const starts = analyzePath([
      h(4, '10.0.0.1', 0),
      h(5, '203.0.113.1', 60),
      h(6, '198.51.100.7', 55),
      h(7, '198.51.100.99', 50),
    ]);
    assert.equal(starts.problemHop, 5, 'the hop number, not its position in the list');
    assert.equal(starts.summary, '50% loss at the destination, starting at hop 5');
    const onlyAtEnd = analyzePath([h(4, '10.0.0.1', 0), h(9, '198.51.100.99', 50)]);
    assert.equal(onlyAtEnd.problemHop, 9);
    assert.equal(onlyAtEnd.summary, '50% loss at the destination, starting at hop 9');
    const first = analyzePath([
      h(1, '10.0.0.1', 0),
      h(2, '203.0.113.1', 40),
      h(3, '203.0.113.2', 40),
      h(4, '198.51.100.99', 40),
    ]);
    assert.equal(first.problemHop, 2, 'the first of several hops that show it');
    assert.deepEqual(first.verdicts, ['ok', 'problem', 'problem', 'problem']);
  });

  it('rounds the loss it reports to a whole percent', () => {
    assert.equal(
      analyzePath([h(1, '10.0.0.1', 33.6)]).summary,
      '34% loss at the destination, starting at hop 1',
    );
  });

  it('does not look at a hop that never answered', () => {
    const a = analyzePath([h(1, '10.0.0.1', 0), h(2, null, 100), h(3, '198.51.100.7', 0)]);
    assert.deepEqual(a.verdicts, ['ok', 'ok', 'ok']);
    assert.equal(a.summary, 'path healthy');
  });
});

describe('what a hop name may be', () => {
  it('keeps a plain host name and trims it', () => {
    assert.equal(cleanName('  router-1.example.net.  '), 'router-1.example.net');
    assert.equal(cleanName('a'), 'a');
    assert.equal(cleanName('a_b.c-d'), 'a_b.c-d');
  });
  it('refuses anything that is not one', () => {
    for (const v of [
      undefined,
      null,
      42,
      {},
      '',
      '   ',
      '.',
      'has space.example',
      'tab\there',
      '<b>x</b>',
      'münchen.example',
    ])
      assert.equal(cleanName(v as unknown), undefined, JSON.stringify(v));
  });
  it('allows 253 characters and not 254', () => {
    assert.equal(cleanName('a'.repeat(253))?.length, 253);
    assert.equal(cleanName('a'.repeat(254)), undefined);
  });
});

describe('the limits on what an agent may report', () => {
  const alt = (i: number, extra: Record<string, unknown> = {}) => ({
    ip: `10.0.0.${i}`,
    flows: 1,
    ...extra,
  });

  it('keeps the first 16 alternatives and no more', () => {
    const many = Array.from({ length: 40 }, (_, i) => alt(i));
    assert.equal(parseAlts(many)!.length, 16);
    assert.equal(parseAlts(many)![15].ip, '10.0.0.15');
  });
  it('bounds the numbers of an alternative', () => {
    const [a, b] = parseAlts([
      alt(1, { flows: 0, loss_pct: -5, avg_ms: -1 }),
      alt(2, { flows: 99, loss_pct: 150, avg_ms: 1e9 }),
    ])!;
    assert.deepEqual([a.flows, a.loss_pct, a.avg_ms], [1, 0, 0]);
    assert.deepEqual([b.flows, b.loss_pct, b.avg_ms], [16, 100, 600000]);
    const [c, d] = parseAlts([
      alt(1, { flows: 2.6, loss_pct: 100, avg_ms: 600000 }),
      alt(2, { flows: 'x', loss_pct: 'x', avg_ms: NaN }),
    ])!;
    assert.equal(c.flows, 3, 'flows are whole');
    assert.deepEqual([c.loss_pct, c.avg_ms], [100, 600000], 'the largest allowed value is allowed');
    assert.deepEqual(
      [d.flows, d.loss_pct, d.avg_ms],
      [1, 0, 0],
      'what is not a number is the lowest value',
    );
  });
  it('keeps an address of 64 characters and drops one of 65', () => {
    const a = parseAlts([
      alt(1),
      { ip: 'x'.repeat(64), flows: 1 },
      { ip: 'x'.repeat(65), flows: 1 },
    ])!;
    assert.deepEqual(
      a.map((r) => r.ip.length),
      [8, 64],
    );
  });

  const route = (extra: Record<string, unknown> = {}) => ({
    flows: 1,
    ips: ['10.0.0.1'],
    reached: true,
    loss_pct: 0,
    avg_ms: 5,
    ...extra,
  });
  it('bounds a multi-flow summary the same way', () => {
    const mp = parseMultipath({
      failed: 99,
      paths: [
        route({ flows: 99, loss_pct: 150, avg_ms: 1e9 }),
        route({ flows: 0, loss_pct: -1, avg_ms: -1, reached: 'yes' }),
      ],
    })!;
    assert.deepEqual(
      mp.paths.map((p) => [p.flows, p.loss_pct, p.avg_ms, p.reached]),
      [
        [16, 100, 600000, true],
        [1, 0, 0, false],
      ],
    );
    assert.equal(mp.failed, 16);
    assert.equal(mp.flows, 17, 'the total is worked out from the bounded routes');
    assert.equal(parseMultipath({ failed: 16, paths: [route()] })!.failed, 16);
    assert.equal(parseMultipath({ failed: -3, paths: [route()] })!.failed, 0);
  });
  it('reports a divergence only when there is more than one route', () => {
    assert.equal(parseMultipath({ paths: [route()] })!.diverged, false);
    assert.equal(
      parseMultipath({ paths: [route(), route({ ips: ['10.0.0.2'] })] })!.diverged,
      true,
    );
  });
  it('keeps 16 routes, 64 hops of each, and addresses up to 64 characters', () => {
    const many = Array.from({ length: 30 }, () => route());
    assert.equal(parseMultipath({ paths: many })!.paths.length, 16);
    const long = parseMultipath({ paths: [route({ ips: [...Array(80).fill('10.0.0.1')] })] })!;
    assert.equal(long.paths[0].ips.length, 64);
    const ips = parseMultipath({
      paths: [route({ ips: ['x'.repeat(64), 'x'.repeat(65), '', 7, null] })],
    })!.paths[0].ips;
    assert.deepEqual(ips, ['x'.repeat(64), null, null, null, null]);
  });
  it('counts broken flows only when some route did reach', () => {
    const ok = route({ flows: 3 });
    const bad = route({ flows: 2, reached: false, ips: ['10.0.0.9'] });
    assert.equal(parseMultipath({ paths: [ok, bad] })!.broken, 2);
    assert.equal(
      parseMultipath({ paths: [bad, bad] })!.broken,
      0,
      'when nothing reached, nothing is "broken" relative to the rest',
    );
  });
});

describe('where failing routes leave the working ones', () => {
  const mp = (paths: ReturnType<typeof parseMultipath>) => paths;
  const flowsOf = (good: (string | null)[], bad: (string | null)[], goodFlows = 3, badFlows = 1) =>
    mp(
      parseMultipath({
        paths: [
          { flows: goodFlows, ips: good, reached: true, loss_pct: 0, avg_ms: 1 },
          { flows: badFlows, ips: bad, reached: false, loss_pct: 100, avg_ms: 0 },
        ],
      }),
    );

  it('reads hops in hop order whatever order they come in, and reports the hop number', () => {
    const r = analyzeBranches(flowsOf(['a', 'b', 'c'], ['a', 'x', null]), [
      { hop: 12 },
      { hop: 10 },
      { hop: 11 },
    ]);
    assert.equal(r.leaveHop, 11, 'the second hop in order is hop 11');
    assert.equal(r.via, 'x');
  });
  it('is silent when every route is fine', () => {
    const r = analyzeBranches(
      parseMultipath({ paths: [{ flows: 2, ips: ['a'], reached: true, loss_pct: 0, avg_ms: 1 }] }),
      [{ hop: 1 }],
    );
    assert.deepEqual(r, { broken: 0, flows: 2, leaveHop: null, via: null, summary: null });
    assert.deepEqual(analyzeBranches(undefined, []), {
      broken: 0,
      flows: 0,
      leaveHop: null,
      via: null,
      summary: null,
    });
  });
  it('says "path does" for one and "paths do" for several, and names no hop when the routes never part', () => {
    const one = analyzeBranches(flowsOf(['a', 'b'], ['a', 'b']), [{ hop: 1 }, { hop: 2 }]);
    assert.equal(one.summary, '1 of 4 path does not reach the destination.');
    assert.equal(one.leaveHop, null);
    const two = analyzeBranches(flowsOf(['a', 'b'], ['a', 'b'], 3, 2), [{ hop: 1 }, { hop: 2 }]);
    assert.equal(two.summary, '2 of 5 paths do not reach the destination.');
    const parted = analyzeBranches(flowsOf(['a', 'b'], ['a', 'x']), [{ hop: 1 }, { hop: 2 }]);
    assert.equal(
      parted.summary,
      '1 of 4 path does not reach the destination. They leave the working paths at hop 2, through x.',
    );
  });
  it('does not look past the hops it was given', () => {
    const r = analyzeBranches(flowsOf(['a', 'b', 'c'], ['a', 'b', 'z']), [{ hop: 1 }, { hop: 2 }]);
    assert.equal(r.leaveHop, null, 'the third hop was not asked about');
  });
});

describe('path MTU limits', () => {
  it('accepts 68 to 65535 bytes', () => {
    assert.equal(parseMtu({ bytes: 68 })!.bytes, 68);
    assert.equal(parseMtu({ bytes: 65535 })!.bytes, 65535);
    assert.equal(parseMtu({ bytes: 67 }), undefined);
    assert.equal(parseMtu({ bytes: 65536 }), undefined);
  });
  it('accepts a hint in the same range and drops it outside', () => {
    assert.equal(parseMtu({ bytes: 1400, hint: 68 })!.hint, 68);
    assert.equal(parseMtu({ bytes: 1400, hint: 65535 })!.hint, 65535);
    assert.equal(parseMtu({ bytes: 1400, hint: 67 })!.hint, undefined);
    assert.equal(parseMtu({ bytes: 1400, hint: 65536 })!.hint, undefined);
    assert.equal(parseMtu({ bytes: 1400, hint: 1400.5 })!.hint, undefined);
  });
  it('bounds the probe count and only believes "silent" next to a size', () => {
    assert.equal(parseMtu({ bytes: 1400, probes: 100 })!.probes, 100);
    assert.equal(parseMtu({ bytes: 1400, probes: 101 })!.probes, 100);
    assert.equal(parseMtu({ bytes: 1400, probes: -4 })!.probes, 0);
    assert.equal(parseMtu({ bytes: 1400, probes: 2.6 })!.probes, 3);
    assert.equal(parseMtu({ bytes: 1400, silent: true })!.silent, true);
    assert.equal(parseMtu({ bytes: 1400, silent: 'true' })!.silent, false, 'only the boolean true');
    assert.equal(parseMtu({ error: 'x', silent: true })!.silent, false);
  });
});
