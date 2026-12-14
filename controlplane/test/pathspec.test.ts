import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hopSpec, pathFacts, pathNote, type HopRow } from '../src/pathspec';

const hop = (n: number, ip: string | null, o: Partial<HopRow> = {}): HopRow => ({
  hop: n,
  ip,
  loss_pct: 0,
  avg_ms: ip ? n * 4 : null,
  asn: null,
  org: null,
  rdns: null,
  verdict: null,
  ...o,
});
const PATH: HopRow[] = [
  hop(1, '192.168.1.1', { avg_ms: 1, org: 'private' }),
  hop(2, '10.20.0.1', { avg_ms: 3, org: 'private' }),
  hop(3, '68.85.1.1', { avg_ms: 9, asn: 7922, org: 'Comcast', rdns: 'be-1.comcast.net' }),
  hop(4, '68.85.2.2', { avg_ms: 12, asn: 7922, org: 'Comcast' }),
  hop(5, null),
  hop(6, null),
  hop(7, '62.115.1.1', { avg_ms: 55, asn: 1299, org: 'Telia' }),
  hop(8, '142.250.1.1', { avg_ms: 58, asn: 15169, org: 'Google' }),
];

describe('hop spec for the path ribbon', () => {
  it('draws the agent, each answering router and the destination, with one link between every pair of nodes', () => {
    const s = hopSpec(PATH, 'dallas-1', 'www.example.com');
    assert.equal(s.nodes[0].title, 'dallas-1');
    assert.equal(s.nodes[0].icon, 'agent');
    assert.equal(s.nodes[s.nodes.length - 1].title, 'www.example.com');
    assert.equal(s.nodes[s.nodes.length - 1].icon, 'server');
    assert.equal(s.links.length, s.nodes.length - 1);
    assert.equal(s.profile.length, s.nodes.length);
  });

  it('folds routers that did not answer into one node, with the hops it stands for', () => {
    const s = hopSpec(PATH, 'a', 't');
    const gap = s.nodes.filter((n) => n.state === 'off');
    assert.equal(gap.length, 1);
    assert.equal(gap[0].title, '2 silent routers');
    assert.equal(gap[0].sub, 'hops 5–6');
    assert.equal(
      hopSpec(
        [
          hop(1, '10.0.0.1', { org: 'private' }),
          hop(2, null),
          hop(3, '8.8.8.8', { org: 'Google', asn: 15169 }),
        ],
        'a',
        't',
      ).nodes.find((n) => n.state === 'off')!.title,
      'No reply',
    );
  });

  it('names the first private hop the gateway and groups the path by who owns it', () => {
    const s = hopSpec(PATH, 'a', 't');
    assert.equal(s.nodes[1].title, 'Gateway');
    assert.equal(s.nodes[1].icon, 'gateway');
    assert.deepEqual(
      s.bands.map((b) => b.label),
      ['Your network', 'Comcast', 'Telia', 'Google'],
    );
    // the silent routers sit inside the stretch they interrupt, so no band is lost or doubled
    const comcast = s.bands.find((b) => b.label === 'Comcast')!;
    assert.equal(comcast.sub, 'AS7922');
    const covered = s.bands.reduce((n, b) => n + (b.to - b.from + 1), 0);
    assert.equal(covered, s.nodes.length, 'every node is in a band');
    for (let i = 1; i < s.bands.length; i++)
      assert.equal(s.bands[i].from, s.bands[i - 1].to + 1, 'bands touch without overlapping');
  });

  it('labels each link with the delay that hop added, and only when it is noticeable', () => {
    const s = hopSpec(PATH, 'a', 't');
    const labels = s.links.map((l) => l.label);
    assert.ok(labels.includes('+43 ms'), 'the jump from 12 ms to 55 ms across the silent routers');
    assert.ok(labels.includes('+2 ms') || labels.includes('+3 ms'));
    assert.ok(labels.every((l) => l === '' || /^\+\d+ ms$/.test(l)));
  });

  it('says where most of the delay is added', () => {
    const s = hopSpec(PATH, 'a', 't');
    assert.match(s.note ?? '', /Most of the delay is added at Telia: \+43 ms of the 58 ms total/);
    assert.equal(s.profile.find((p) => p.label === 'Telia')!.delta, 43);
  });

  it('marks the hop where loss starts, breaks the link into it and says so first', () => {
    const lossy = PATH.map((h) =>
      h.hop === 7
        ? { ...h, loss_pct: 40, verdict: 'problem' }
        : h.hop === 8
          ? { ...h, loss_pct: 38 }
          : h,
    );
    const s = hopSpec(lossy, 'a', 't');
    const bad = s.nodes.findIndex((n) => n.state === 'bad');
    assert.equal(s.nodes[bad].badge, '!');
    assert.equal(s.links[bad - 1].state, 'bad');
    assert.match(s.note ?? '', /Loss starts at hop 7 \(Telia\) and continues to the destination/);
    assert.ok(
      s.nodes[bad].metrics.some((m) => m.k === 'Loss' && m.v === '40%' && m.tone === 'bad'),
    );
  });

  it('does not blame a router that only rate-limits probes', () => {
    const limited = PATH.map((h) => (h.hop === 4 ? { ...h, loss_pct: 60, verdict: 'ignored' } : h));
    const s = hopSpec(limited, 'a', 't');
    assert.ok(!s.nodes.some((n) => n.state === 'bad'));
    assert.ok(s.nodes.some((n) => n.state === 'warn'));
  });

  it('adds a destination that was not reached when the last probe never came back', () => {
    const s = hopSpec(
      [
        hop(1, '192.168.1.1', { org: 'private' }),
        hop(2, '68.85.1.1', { org: 'Comcast', asn: 7922 }),
        hop(3, null),
        hop(4, null),
      ],
      'a',
      'www.example.com',
    );
    const end = s.nodes[s.nodes.length - 1];
    assert.equal(end.title, 'www.example.com');
    assert.equal(end.sub, 'not reached');
    assert.equal(end.state, 'bad');
    assert.match(s.note ?? '', /destination did not answer/);
    assert.equal(s.links.length, s.nodes.length - 1);
  });

  it('handles a path with one hop, none, and hops given out of order', () => {
    assert.equal(
      hopSpec([hop(1, '203.0.113.9', { avg_ms: 4, org: 'Example', asn: 64500 })], 'a', 'x.test')
        .nodes.length,
      2,
    );
    const none = hopSpec([], 'a', 'x.test');
    assert.equal(none.nodes.length, 2);
    assert.equal(none.links.length, 1);
    const shuffled = hopSpec(
      [PATH[3], PATH[0], PATH[7], PATH[1], PATH[2], PATH[5], PATH[4], PATH[6]],
      'a',
      't',
    );
    assert.deepEqual(
      shuffled.nodes.map((n) => n.title),
      hopSpec(PATH, 'a', 't').nodes.map((n) => n.title),
    );
  });

  it('never throws on partial data (strings from the database, missing numbers)', () => {
    const s = hopSpec(
      [
        {
          hop: 1,
          ip: '1.1.1.1',
          loss_pct: '0',
          avg_ms: '12.5',
          jitter_ms: '7',
          asn: null,
          org: null,
          rdns: null,
          verdict: null,
        },
        { hop: 2, ip: '2.2.2.2', loss_pct: null, avg_ms: null },
      ],
      'a',
      't',
    );
    assert.equal(s.nodes[1].metrics.find((m) => m.k === 'Jitter')!.v, '7.0 ms');
    assert.ok(s.nodes.length >= 3);
  });

  it('summarises the path in a line of facts', () => {
    const facts = pathFacts(PATH);
    assert.deepEqual(
      facts.slice(0, 3).map((f) => `${f.value} ${f.label}`),
      ['8 hops', '3 networks', '58 ms to the destination'],
    );
    const lossy = pathFacts(
      PATH.map((h) => (h.hop === 7 ? { ...h, loss_pct: 40, verdict: 'problem' } : h)),
    );
    const l = lossy.find((f) => f.label === 'loss from hop 7')!;
    assert.equal(l.value, '40%');
    assert.equal(l.tone, 'bad');
    assert.ok(!pathFacts(PATH).some((f) => f.label.startsWith('loss')));
  });

  it('does not put the loss of a rate-limited router first: the loss that counts is the destination’s', () => {
    // a router answers 20% of the probes sent to it and the destination answers all of them
    const limited = pathFacts(
      PATH.map((h) => (h.hop === 7 ? { ...h, loss_pct: 80, verdict: 'ignored' } : h)),
    );
    assert.ok(!limited.some((f) => f.label.startsWith('loss')), 'no loss is headlined');
    const atDestination = pathFacts(
      PATH.map((h) => (h.hop === 8 ? { ...h, loss_pct: 12, verdict: 'ok' } : h)),
    );
    const d = atDestination.find((f) => f.label === 'loss at the destination')!;
    assert.equal(d.value, '12%');
    assert.equal(d.tone, 'bad');
  });

  it('words loss at the destination alone apart from loss that starts on the way', () => {
    // the path is clean and the destination drops probes: nothing to chase in the network
    const terminal = pathNote(
      PATH.map((h) => (h.hop === 8 ? { ...h, loss_pct: 30, verdict: 'problem' } : h)),
      [],
      [],
      true,
    );
    assert.match(terminal ?? '', /clean up to the destination/);
    assert.match(terminal ?? '', /at the destination itself/);
    assert.doesNotMatch(terminal ?? '', /dropped on the way/);
    // loss that starts at a router and goes on to the destination is dropped in transit
    const forwarding = pathNote(
      PATH.map((h) =>
        h.hop >= 7 ? { ...h, loss_pct: 30, verdict: h.hop === 7 ? 'problem' : 'ok' } : h,
      ),
      [],
      [],
      true,
    );
    assert.match(forwarding ?? '', /Loss starts at hop 7/);
    assert.match(forwarding ?? '', /dropped on the way/);
    // and the figure first is the destination's, not a hop number that is the destination
    const facts = pathFacts(
      PATH.map((h) => (h.hop === 8 ? { ...h, loss_pct: 30, verdict: 'problem' } : h)),
    );
    assert.ok(facts.some((f) => f.label === 'loss at the destination' && f.value === '30%'));
    assert.ok(!facts.some((f) => f.label.startsWith('loss from hop')));
  });

  it('says a destination that ignores the trace is reachable when the check itself passed', () => {
    const silent = PATH.map((h) => (h.hop === 8 ? { ...h, ip: null, avg_ms: null } : h));
    const note = pathNote(silent, [], [], false, undefined, undefined, null, true);
    assert.match(note ?? '', /check itself succeeded, so the destination is reachable/);
    assert.doesNotMatch(note ?? '', /rate limiting/, 'no router lost anything, so no caveat');
    assert.match(
      pathNote(silent, [], [], false, undefined, undefined, null, false) ?? '',
      /did not answer these probes/,
    );
  });

  it('shows a small steady loss at the destination that one run cannot show, from 2%', () => {
    const seen = (avg: number, runs = 40, withLoss = 12) =>
      ({ destLoss: { runs, withLoss, avg } }) as never;
    const noisy = pathFacts(PATH, undefined, undefined, seen(0.2));
    assert.ok(!noisy.some((f) => f.label.includes('over')), 'under half a percent is noise');
    const warn = pathFacts(PATH, undefined, undefined, seen(1.1)).find(
      (f) => f.label === 'destination loss over 40 runs',
    )!;
    assert.equal(warn.tone, 'warn');
    const bad = pathFacts(PATH, undefined, undefined, seen(3.2)).find(
      (f) => f.label === 'destination loss over 40 runs',
    )!;
    assert.equal(bad.tone, 'bad');
    assert.match(bad.value, /3\.2/);
    assert.match(
      pathNote(PATH, [], [], true, undefined, undefined, seen(3.2)) ?? '',
      /dropped .* of the probes over the last 40 runs/,
    );
    assert.ok(
      !pathFacts(PATH, undefined, undefined, seen(3.2, 3)).some((f) => f.label.includes('over')),
      'three runs say too little',
    );
  });

  it('says that a destination that does not answer cannot show where loss starts', () => {
    const silent = PATH.map((h) => (h.hop === 8 ? { ...h, ip: null, avg_ms: null } : h));
    const lossy = silent.map((h) => (h.hop === 7 ? { ...h, loss_pct: 40, verdict: 'ignored' } : h));
    const note = pathNote(lossy, [], [], false);
    assert.match(note ?? '', /cannot be told from rate limiting/);
    // with no loss on any router there is nothing to caveat
    assert.doesNotMatch(pathNote(silent, [], [], false) ?? '', /rate limiting/);
  });
});

import { redirectFacts, redirectSpec, type RedirectHop } from '../src/pathspec';

describe('redirect chains', () => {
  const chain: RedirectHop[] = [
    { from: 'http://shop.example.com/', status: 301, to: 'https://shop.example.com/', ms: 120 },
    {
      from: 'https://shop.example.com/',
      status: 302,
      to: 'https://www.shop.example.com/en/home',
      ms: 80,
    },
  ];
  it('draws the address asked for, each address it was sent on to, and what the last one answered', () => {
    const s = redirectSpec(chain, 'https://www.shop.example.com/en/home', 200);
    assert.deepEqual(
      s.nodes.map((n) => n.title),
      ['shop.example.com', 'shop.example.com', 'www.shop.example.com'],
    );
    assert.deepEqual(
      s.links.map((l) => l.label),
      ['301 · 120 ms', '302 · 80 ms'],
    );
    assert.equal(s.links.length, s.nodes.length - 1);
    assert.equal(s.nodes[2].icon, 'app');
    assert.equal(s.nodes[2].state, 'ok');
    assert.equal(s.nodes[2].metrics[0].v, '200');
    assert.ok(
      s.nodes[1].detail.some(([, v]) => /upgrade from http to https/.test(v)),
      'an http to https upgrade is called out',
    );
    assert.ok(
      s.nodes[2].detail.some(([, v]) => /a different site/.test(v)),
      'a change of host is called out',
    );
    assert.equal(s.note, undefined);
  });
  it('marks a chain that ends in an error, and warns about long or slow chains', () => {
    const bad = redirectSpec(chain, 'x', 503);
    assert.equal(bad.nodes[2].state, 'bad');
    assert.equal(bad.nodes[2].badge, '!');
    const many = Array.from({ length: 5 }, (_, i) => ({
      from: `https://a.test/${i}`,
      status: 302,
      to: `https://a.test/${i + 1}`,
      ms: 50,
    }));
    assert.match(redirectSpec(many, 'x', 200).note ?? '', /5 redirects/);
    const slow = redirectSpec(
      [{ from: 'https://a.test/', status: 301, to: 'https://b.test/', ms: 1400 }],
      'x',
      200,
    );
    assert.match(slow.note ?? '', /1\.4 s/);
    assert.equal(slow.links[0].state, 'warn');
  });
  it('summarises the chain', () => {
    assert.deepEqual(
      redirectFacts(chain).map((f) => `${f.value} ${f.label}`),
      ['2 redirects', '200 ms spent redirecting', '2 sites'],
    );
    assert.equal(redirectFacts([chain[0]])[0].label, 'redirect');
  });
});

import type { MultiPath } from '../src/netpath';

describe('paths that split', () => {
  const alt = (ip: string, flows: number, o: Record<string, unknown> = {}) => ({
    ip,
    flows,
    loss_pct: 0,
    avg_ms: 6,
    ...o,
  });
  const split: HopRow[] = [
    hop(1, '192.168.1.1', { avg_ms: 1, org: 'private' }),
    hop(2, '203.0.113.1', {
      avg_ms: 6,
      asn: 64500,
      org: 'Example Net',
      alts: [
        alt('203.0.113.1', 3, { asn: 64500, org: 'Example Net' }),
        alt('203.0.113.2', 1, { asn: 64500, org: 'Example Net' }),
      ],
    }),
    hop(3, '198.51.100.7', { avg_ms: 12, asn: 64501, org: 'Example Cloud' }),
  ];
  const route = (ips: (string | null)[], flows: number, reached: boolean) => ({
    flows,
    ips,
    reached,
    loss_pct: reached ? 0 : 100,
    avg_ms: 10,
  });
  const healthy: MultiPath = {
    flows: 4,
    failed: 0,
    diverged: true,
    broken: 0,
    paths: [
      route(['192.168.1.1', '203.0.113.1', '198.51.100.7'], 3, true),
      route(['192.168.1.1', '203.0.113.2', '198.51.100.7'], 1, true),
    ],
  };
  const broken: MultiPath = {
    flows: 4,
    failed: 0,
    diverged: true,
    broken: 1,
    paths: [
      route(['192.168.1.1', '203.0.113.1', '198.51.100.7'], 3, true),
      route(['192.168.1.1', '203.0.113.2', null], 1, false),
    ],
  };

  it('draws a hop answered by several routers as one node with a chip for each', () => {
    const s = hopSpec(split, 'a', 'app.example.com', healthy);
    const n = s.nodes[2];
    assert.equal(n.badge, '×2');
    assert.equal(n.title, 'Example Net');
    assert.equal(n.sub, '2 routers · hop 2');
    assert.deepEqual(
      n.branches!.map((b) => [b.title, b.sub, b.share, b.state]),
      [
        ['203.0.113.1', 'Example Net · AS64500', '3 of 4', 'ok'],
        ['203.0.113.2', 'Example Net · AS64500', '1 of 4', 'ok'],
      ],
    );
    assert.ok(n.detail.some(([k, v]) => k === 'Via 203.0.113.2' && /1 of 4 paths/.test(v)));
    assert.equal(s.nodes.length, 4, 'a split does not add nodes');
    assert.match(
      s.note ?? '',
      /4 flows probed, 2 different routes seen, and all of them reach the destination/,
    );
  });

  it('marks the router on the route that does not arrive and says where it leaves the others', () => {
    const s = hopSpec(split, 'a', 'app.example.com', broken);
    const n = s.nodes[2];
    assert.equal(n.state, 'bad');
    assert.equal(n.badge, '!');
    assert.deepEqual(
      n.branches!.map((b) => b.state),
      ['ok', 'bad'],
    );
    assert.match(n.branches![1].text, /does not reach the destination/);
    assert.equal(
      s.note,
      '1 of 4 path does not reach the destination. They leave the working paths at hop 2, through 203.0.113.2.',
    );
    assert.deepEqual(
      pathFacts(split, broken).find((f) => /routes/.test(f.label)),
      { label: 'routes, 1 of 4 flows do not arrive', value: '2', tone: 'bad' },
    );
  });

  it('is unchanged without alternatives or without a summary', () => {
    const plain = hopSpec(
      split.map((h) => ({ ...h, alts: null })),
      'a',
      't',
    );
    assert.ok(plain.nodes.every((n) => !n.branches));
    const noSummary = hopSpec(split, 'a', 't');
    assert.deepEqual(
      noSummary.nodes[2].branches!.map((b) => b.state),
      ['ok', 'ok'],
      'chips still show, nothing is called broken',
    );
    assert.ok(!pathFacts(split).some((f) => /routes/.test(f.label)));
  });

  it('reads alternatives that carry numbers as strings, and lossy routers as degraded', () => {
    const odd = split.map((h) =>
      h.hop === 2
        ? { ...h, alts: [alt('203.0.113.1', 3), alt('203.0.113.2', 1, { loss_pct: '30' })] }
        : h,
    ) as HopRow[];
    const n = hopSpec(odd, 'a', 't').nodes[2];
    assert.equal(n.state, 'warn');
    assert.match(n.branches![1].text, /30% loss/);
  });
});

describe('path MTU in the summary', () => {
  const one: HopRow[] = [
    hop(1, '192.168.1.1', { avg_ms: 1, org: 'private' }),
    hop(2, '203.0.113.9', { avg_ms: 9, asn: 64500, org: 'Example Net' }),
  ];
  const mtu = (bytes: number, silent = false) => ({ bytes, probes: 10, silent });
  it('shows the size as a fact, marked when it is below the usual 1500', () => {
    assert.deepEqual(
      pathFacts(one, undefined, mtu(1500)).find((f) => f.label === 'path MTU'),
      { label: 'path MTU', value: '1500' },
    );
    assert.deepEqual(
      pathFacts(one, undefined, mtu(1400)).find((f) => f.label === 'path MTU'),
      { label: 'path MTU', value: '1400', tone: 'warn' },
    );
    assert.ok(!pathFacts(one).some((f) => /MTU/.test(f.label)));
    assert.ok(
      !pathFacts(one, undefined, { bytes: null, probes: 0, silent: false, error: 'no ping' }).some(
        (f) => /MTU/.test(f.label),
      ),
      'nothing to show when it could not be measured',
    );
  });
  it('says so first when larger packets are dropped without a reply', () => {
    const f = pathFacts(one, undefined, mtu(1400, true)).find((x) => /MTU/.test(x.label))!;
    assert.deepEqual(
      [f.value, f.tone, f.label],
      ['1400', 'bad', 'path MTU, larger packets dropped silently'],
    );
    assert.match(
      hopSpec(one, 'a', 't', undefined, mtu(1400, true)).note ?? '',
      /Packets larger than 1400 bytes are dropped without a reply\. Small requests work and large ones stall/,
    );
    assert.match(
      hopSpec(one, 'a', 't', undefined, mtu(1400)).note ?? '',
      /healthy/,
      'an announced limit is a fact, not a fault',
    );
  });
});
