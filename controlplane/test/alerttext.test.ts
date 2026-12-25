import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tellingOf, type Story } from '../src/alerttext';
import { spanText } from '../src/spantext';

// What people read when an alert reaches them, word for word: most of them see nothing else of the product.
const NOW = Date.parse('2026-03-02T10:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000);
const iso = (seconds: number) => ago(seconds).toISOString();

interface Over extends Omit<Partial<Story>, 'rule' | 'check' | 'run' | 'detail'> {
  rule?: Partial<Story['rule']>;
  check?: Partial<Story['check']>;
  run?: Partial<NonNullable<Story['run']>> | null;
  detail?: Partial<Story['detail']>;
}
const story = (o: Over = {}): Story => ({
  state: 'firing',
  ts: ago(0),
  team: 'Main',
  agent: 'paris',
  others: null,
  why: { reach: '', slower: '', points: '' },
  changes: '',
  dedup: 'r:c:a',
  publicUrl: 'https://mon.test',
  page: '/alerts/state/r/c/a',
  ...o,
  detail: { since: iso(0), ...o.detail },
  rule: {
    name: 'Shop down',
    kind: 'consecutive_failures',
    threshold: '0',
    consecutive: 2,
    min_agents: null,
    error_contains: null,
    message_template: null,
    severity: 'warning',
    ...o.rule,
  },
  check: {
    name: 'Shop',
    slug: 'shop',
    type: 'http',
    target: 'https://user:pw@shop.test/',
    group_name: null,
    interval_seconds: 60,
    ...o.check,
  },
  run:
    o.run === null
      ? null
      : {
          uid: 'job-7',
          ts: ago(1),
          status: 'failed',
          error: 'dial tcp 192.0.2.1:443: connection refused',
          duration_ms: 40,
          data: null,
          site: 'Paris',
          ...o.run,
        },
});
const text = (o: Over = {}) => tellingOf(story(o), NOW).message;
const RUN = 'https://mon.test/runs/job-7';
const PAGE = 'https://mon.test/alerts/state/r/c/a';
const REFUSED =
  'Could not connect to 192.0.2.1:443: connection refused. The host is reachable, but nothing is listening on that port, or a firewall turns the connection away.';

describe('the standard text of an alert', () => {
  it('says what is wrong, where, what it points at and how the others are doing', () => {
    assert.equal(
      text({
        others: { n: 2, failing: 0 },
        changes: 'Recent changes: deploy "v9" (3 min ago)',
      }),
      `[FIRING] Shop down: Shop from paris: failed 2 times in a row. ${REFUSED} The other 2 locations are passing. Recent changes: deploy "v9" (3 min ago). ${RUN}`,
    );
  });

  it('counts the others correctly', () => {
    const others = (n: number, failing: number) =>
      tellingOf(story({ others: { n, failing } }), NOW).fields!.others;
    assert.equal(others(0, 0), '');
    assert.equal(others(1, 0), 'The other location is passing.');
    assert.equal(others(1, 1), 'The other location is failing too.');
    assert.equal(others(3, 0), 'The other 3 locations are passing.');
    assert.equal(others(3, 1), '1 of the other 3 locations is failing too.');
    assert.equal(others(3, 2), '2 of the other 3 locations are failing too.');
    assert.equal(others(3, 3), 'The other 3 locations are failing too.');
  });

  it('adds nothing when a run failed without saying why', () => {
    assert.equal(
      text({ rule: { consecutive: 1 }, run: { error: null } }),
      `[FIRING] Shop down: Shop from paris: failed. ${RUN}`,
    );
  });

  it('says what a number is now, next to its limit', () => {
    const slow = { kind: 'duration_over_ms', threshold: '3000' } as const;
    const run = { status: 'passed', error: null, duration_ms: 3412 };
    assert.equal(
      text({ rule: slow, run, detail: { reading: '3412 ms' } }),
      `[FIRING] Shop down: Shop from paris: took over 3000 ms for 2 runs in a row (now 3412 ms). ${RUN}`,
    );
    assert.equal(
      text({
        state: 'ok',
        rule: slow,
        run: { ...run, duration_ms: 180 },
        detail: { since: iso(720), reading: '180 ms' },
      }),
      `[RESOLVED] Shop down: Shop from paris. It lasted 12 min. Now 180 ms. ${RUN}`,
    );
  });

  it('says what is normal, for a rule about being slower than usual', () => {
    const o = (basis: string): Over => ({
      rule: { kind: 'duration_anomaly', threshold: '4', consecutive: 1 },
      run: { status: 'passed', error: null, duration_ms: 812 },
      detail: { reading: '812 ms (normally about 160 ms)', usual: { ms: 160, basis } },
    });
    assert.equal(
      text(o('the last 14 days')),
      `[FIRING] Shop down: Shop from paris: slower than usual (now 812 ms; about 160 ms is normal). ${RUN}`,
    );
    assert.match(
      text(o('this hour of the week')),
      /\(now 812 ms; about 160 ms is normal at this hour of the week\)/,
    );
  });

  it('names the locations when several have to agree, and says what is left at the end', () => {
    const rule = { consecutive: 1, min_agents: 2 };
    const at = (failing: string[], total = 3) => ({ since: iso(0), quorum: { failing, total } });
    assert.equal(
      text({ rule, detail: at(['dallas', 'raleigh']), others: { n: 2, failing: 1 } }),
      `[FIRING] Shop down: Shop from 2 of 3 locations (dallas, raleigh): failed. ${REFUSED} ${RUN}`,
    );
    const over = (failing: string[]) =>
      text({
        state: 'ok',
        rule,
        run: { status: 'passed', error: null },
        detail: { ...at(failing), since: iso(90) },
      });
    assert.equal(
      over(['raleigh']),
      `[RESOLVED] Shop down: Shop: only 1 of 3 locations still sees it (raleigh). It lasted 2 min. ${RUN}`,
    );
    assert.equal(
      over([]),
      `[RESOLVED] Shop down: Shop: no location sees it any more. It lasted 2 min. ${RUN}`,
    );
  });

  it('says that nobody is looking, without naming the hidden agent that noted it', () => {
    const rule = { kind: 'no_data', consecutive: 1 } as const;
    const said = tellingOf(
      story({ rule, agent: 'heartbeat', run: { error: 'No agent has reported for 60 minutes' } }),
      NOW,
    );
    assert.equal(
      said.message,
      `[FIRING] Shop down: Shop. No agent has reported for 60 minutes ${RUN}`,
    );
    assert.equal(said.agent, '');
    assert.equal(said.fields!.locations, '');
    assert.equal(
      text({
        state: 'ok',
        rule,
        run: { status: 'passed', error: null },
        detail: { since: iso(7200) },
      }),
      `[RESOLVED] Shop down: Shop is being checked again from paris. It lasted 2 h. ${RUN}`,
    );
  });

  it('has no place for a job that calls in', () => {
    const said = tellingOf(
      story({
        agent: 'heartbeat',
        rule: { consecutive: 1 },
        check: { type: 'heartbeat', name: 'Backup' },
        run: { error: 'disk full' },
      }),
      NOW,
    );
    assert.equal(said.message, `[FIRING] Shop down: Backup: failed. Disk full. ${RUN}`);
    assert.equal(said.agent, 'heartbeat', 'receivers have always had this name for it');
  });

  it('says how long it has lasted when it speaks up again, and leads to where it can be taken on', () => {
    assert.equal(
      text({ rule: { consecutive: 1 }, detail: { since: iso(8040), reminder: true } }),
      `[STILL FIRING] Shop down: Shop from paris: failed. It has lasted 2 h 14 min so far. ${REFUSED} ${PAGE}`,
    );
    const said = tellingOf(
      story({
        state: 'escalated',
        rule: { message_template: 'for the first channel' },
        detail: { since: iso(1860) },
      }),
      NOW,
    );
    assert.equal(
      said.message,
      `[ESCALATED] Shop down: Shop from paris. It has been firing for 31 min and nobody has acknowledged it. ${REFUSED} ${PAGE}`,
    );
    assert.equal(said.severity, 'critical');
    assert.equal(said.state, 'firing', 'for receivers it is the same alert, still open');
  });

  it('says so when people hear of it late, and when the newest result is old', () => {
    assert.equal(
      text({ rule: { consecutive: 1 }, detail: { since: iso(10800) }, run: { ts: ago(2400) } }),
      `[FIRING] Shop down: Shop from paris: failed. It started 3 h ago. The last result came 40 min ago. ${REFUSED} ${RUN}`,
    );
    assert.doesNotMatch(
      text({
        detail: { since: iso(10800) },
        run: { ts: ago(2400) },
        check: { interval_seconds: 86400 },
      }),
      /last result/,
      'a check that runs once a day has no fresher one',
    );
  });

  it('puts a length of time the way people say it', () => {
    const spans: [number, string][] = [
      [0, '0 s'],
      [89, '89 s'],
      [90, '2 min'],
      [5340, '89 min'],
      [5400, '1 h 30 min'],
      [7200, '2 h'],
      [8040, '2 h 14 min'],
      [172800, '2 d'],
      [273600, '3 d 4 h'],
    ];
    for (const [seconds, said] of spans) assert.equal(spanText(seconds * 1000), said);
  });

  it('leaves links out when the server does not know its address', () => {
    assert.doesNotMatch(text({ publicUrl: '' }), /http|\/runs/);
    assert.equal(tellingOf(story({ publicUrl: '' }), NOW).run, undefined);
  });

  it('still says what it can when the run is gone', () => {
    assert.equal(
      text({ run: null }),
      '[FIRING] Shop down: Shop from paris: failed 2 times in a row.',
    );
  });
});

describe('the fields a template can use', () => {
  it('fills them, and leaves passwords in the address out', () => {
    const f = tellingOf(
      story({
        state: 'ok',
        ts: ago(60),
        run: { status: 'passed', error: null, duration_ms: 90 },
        detail: { since: iso(780), quorum: { failing: ['oslo'], total: 4 } },
        rule: { min_agents: 2, consecutive: 1 },
      }),
      NOW,
    ).fields!;
    assert.equal(f.target, 'https://shop.test/');
    assert.equal(f.state, 'ok');
    assert.equal(f.status, 'RESOLVED');
    assert.equal(f.condition, 'failed, seen by at least 2 locations');
    assert.equal(f.locations, 'oslo');
    assert.equal(f.locations_failing, '1');
    assert.equal(f.locations_total, '4');
    assert.equal(f.lasted, '12 min', 'until it ended, not until now');
    assert.equal(f.since, '2026-03-02T09:47:00.000Z');
    assert.equal(f.duration_ms, '90');
    assert.equal(f.link, RUN);
    assert.equal(f.alert_link, PAGE);
    assert.equal(f.dedup, 'r:c:a');
  });

  it("uses the rule's own message, with {{state}} as the label people know", () => {
    const said = tellingOf(
      story({ rule: { message_template: '{{state}} {{check_name}}: {{error}} {{nope}}' } }),
      NOW,
    );
    assert.equal(said.message, 'FIRING Shop: dial tcp 192.0.2.1:443: connection refused {{nope}}');
    assert.equal(said.fields!.message, said.message);
  });
});
