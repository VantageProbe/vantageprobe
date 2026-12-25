import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_PAGE,
  DEFAULT_VIEW,
  selectAgents,
  viewFrom,
  viewLink,
  type AgentView,
} from '../src/agentlist';
import type { AgentListRow } from '../src/pages.agents';

const NOW = Date.now();
const seen = (secs: number) => new Date(NOW - secs * 1000);
const agent = (name: string, over: Partial<AgentListRow> = {}): AgentListRow => ({
  id: name,
  name,
  site: '',
  enabled: true,
  version: '1.0.0',
  hostname: null,
  browser: true,
  provider: null,
  region: null,
  lat: null,
  lon: null,
  location_label: 'Somewhere',
  location_source: 'manual',
  health: null,
  sysinfo: null,
  sysinfo_at: null,
  echo_port: 7070,
  last_seen: seen(5),
  health_at: null,
  online: true,
  echo_host: null,
  warnings: [],
  ...over,
});
const view = (over: Partial<AgentView> = {}): AgentView => ({ ...DEFAULT_VIEW, ...over });
const names = (rows: AgentListRow[]) => rows.map((a) => a.name);
const warn = [{ level: 'warn', text: 'old' }] as AgentListRow['warnings'];

describe('the agents list', () => {
  const fleet = [
    agent('b-online', { site: 'dallas', last_seen: seen(10), version: '1.10.0' }),
    agent('a-offline', { online: false, last_seen: seen(900), site: 'berlin', version: '1.2.0' }),
    agent('c-warned', { warnings: warn, last_seen: seen(30), site: 'dallas', version: '1.9.0' }),
    agent('d-disabled', { enabled: false, online: false, last_seen: seen(9000), version: '1.2.0' }),
    agent('e-never', { online: false, last_seen: null, site: '', version: null }),
    agent('f-unplaced', {
      location_label: null,
      echo_port: null,
      last_seen: seen(20),
      site: 'oslo',
    }),
  ];

  describe('narrowing', () => {
    it('counts every state over the whole fleet, whatever is selected', () => {
      const all = selectAgents(fleet, view()).counts;
      const offline = selectAgents(fleet, view({ filter: 'offline' })).counts;
      assert.deepEqual(offline, all);
      assert.deepEqual(
        [all.all, all.online, all.offline, all.attention, all.disabled, all.unplaced, all.silent],
        [6, 3, 2, 1, 1, 1, 1],
      );
    });

    it('shows only the agents in the chosen state', () => {
      const of = (filter: AgentView['filter']) =>
        names(selectAgents(fleet, view({ filter })).rows).sort();
      assert.deepEqual(of('offline'), ['a-offline', 'e-never']);
      assert.deepEqual(of('attention'), ['c-warned']);
      assert.deepEqual(of('disabled'), ['d-disabled']);
      assert.deepEqual(of('unplaced'), ['f-unplaced']);
      assert.deepEqual(of('silent'), ['f-unplaced']);
    });

    it('a disabled agent is disabled, not also offline', () => {
      assert.ok(
        !names(selectAgents(fleet, view({ filter: 'offline' })).rows).includes('d-disabled'),
      );
    });

    it('searches name, site, host and place without regard to case, together with the state', () => {
      const find = (q: string, filter: AgentView['filter'] = 'all') =>
        names(selectAgents(fleet, view({ q, filter })).rows).sort();
      assert.deepEqual(find('DALLAS'), ['b-online', 'c-warned']);
      assert.deepEqual(find('dallas', 'attention'), ['c-warned']);
      assert.deepEqual(find('somewhere', 'disabled'), ['d-disabled']);
      assert.deepEqual(find('nothing like this'), []);
      const hosted = [agent('x', { hostname: 'edge-07.example.com' })];
      assert.deepEqual(names(selectAgents(hosted, view({ q: 'edge-07' })).rows), ['x']);
    });
  });

  describe('ordering', () => {
    const order = (sort: AgentView['sort'], dir: AgentView['dir']) =>
      names(selectAgents(fleet, view({ sort, dir })).rows);

    it('puts what needs a look first by default: offline, then warned, then the rest, disabled last', () => {
      assert.deepEqual(order('status', 'asc'), [
        'a-offline',
        'e-never',
        'c-warned',
        'b-online',
        'f-unplaced',
        'd-disabled',
      ]);
    });

    it('orders by name the way a person reads it, numbers included', () => {
      const numbered = ['agent-10', 'agent-2', 'agent-1'].map((n) => agent(n));
      assert.deepEqual(names(selectAgents(numbered, view({ sort: 'name' })).rows), [
        'agent-1',
        'agent-2',
        'agent-10',
      ]);
      assert.deepEqual(names(selectAgents(numbered, view({ sort: 'name', dir: 'desc' })).rows), [
        'agent-10',
        'agent-2',
        'agent-1',
      ]);
    });

    it('orders by when each was last seen, and an agent never seen is the stalest', () => {
      assert.deepEqual(order('seen', 'asc'), [
        'b-online',
        'f-unplaced',
        'c-warned',
        'a-offline',
        'd-disabled',
        'e-never',
      ]);
      assert.deepEqual(order('seen', 'desc'), [
        'e-never',
        'd-disabled',
        'a-offline',
        'c-warned',
        'f-unplaced',
        'b-online',
      ]);
    });

    it('orders versions as numbers, not as text', () => {
      const sorted = order('version', 'asc').filter((n) => n !== 'e-never');
      assert.deepEqual(sorted.slice(-1), ['b-online'], '1.10.0 is after 1.9.0');
    });

    it('keeps agents with no value last in either direction', () => {
      const lastTwo = (sort: AgentView['sort'], dir: AgentView['dir']) =>
        order(sort, dir).slice(-2).sort();
      // d-disabled and e-never have no site
      assert.deepEqual(lastTwo('site', 'asc'), ['d-disabled', 'e-never']);
      assert.deepEqual(lastTwo('site', 'desc'), ['d-disabled', 'e-never']);
      // only e-never has no version
      assert.equal(order('version', 'asc').at(-1), 'e-never');
      assert.equal(order('version', 'desc').at(-1), 'e-never');
    });

    it('breaks a tie by name, so the order does not change between requests', () => {
      const tied = ['c', 'a', 'b'].map((n) => agent(n, { site: 'same' }));
      assert.deepEqual(names(selectAgents(tied, view({ sort: 'site' })).rows), ['a', 'b', 'c']);
    });
  });

  describe('paging', () => {
    const many = Array.from({ length: 2 * AGENT_PAGE + 30 }, (_, i) =>
      agent(`agent-${String(i).padStart(4, '0')}`),
    );

    it('cuts pages after narrowing and ordering the whole fleet', () => {
      const first = selectAgents(many, view({ sort: 'name' }));
      assert.equal(first.rows.length, AGENT_PAGE);
      assert.equal(first.pages, 3);
      assert.equal(first.matching, many.length);
      const last = selectAgents(many, view({ sort: 'name', page: 3 }));
      assert.equal(last.rows.length, 30);
      assert.equal(last.rows[0].name, 'agent-0200');
    });

    it('shows the last page when a later one is asked for, and the first for nonsense', () => {
      assert.equal(selectAgents(many, view({ page: 999 })).page, 3);
      assert.equal(viewFrom((n) => ({ page: '-4' })[n] ?? '').page, 1);
      assert.equal(viewFrom((n) => ({ page: 'x' })[n] ?? '').page, 1);
    });

    it('finds an agent beyond the first page by search', () => {
      assert.deepEqual(names(selectAgents(many, view({ q: 'agent-0229' })).rows), ['agent-0229']);
    });

    it('is one page for an empty result', () => {
      const none = selectAgents(many, view({ q: 'zzz' }));
      assert.deepEqual([none.pages, none.page, none.rows.length], [1, 1, 0]);
    });
  });
});

describe('the address of a view', () => {
  const get = (q: Record<string, string>) => (n: string) => q[n] ?? '';

  it('falls back to the default for anything it does not understand', () => {
    assert.deepEqual(
      viewFrom(get({ f: 'bogus', sort: 'drop table', dir: 'sideways', page: '1e9x' })),
      DEFAULT_VIEW,
    );
  });

  it('takes the first direction of a column when none is given', () => {
    assert.equal(viewFrom(get({ sort: 'seen' })).dir, 'desc');
    assert.equal(viewFrom(get({ sort: 'name' })).dir, 'asc');
  });

  it('limits the search text', () => {
    assert.equal(viewFrom(get({ q: 'x'.repeat(500) })).q.length, 100);
  });

  it('leaves out everything that is the default', () => {
    assert.equal(viewLink(DEFAULT_VIEW), '/agents');
    assert.equal(viewLink(DEFAULT_VIEW, { filter: 'offline' }), '/agents?f=offline');
    assert.equal(viewLink(DEFAULT_VIEW, { sort: 'seen', dir: 'desc' }), '/agents?sort=seen');
    assert.equal(viewLink(DEFAULT_VIEW, { sort: 'seen', dir: 'asc' }), '/agents?sort=seen&dir=asc');
  });

  it('keeps the rest of the view when one part changes, and starts again from page 1', () => {
    const v = view({ filter: 'offline', q: 'dal', sort: 'site', page: 3 });
    assert.equal(viewLink(v, { page: 4 }), '/agents?f=offline&q=dal&sort=site&page=4');
    assert.equal(viewLink(v, { filter: 'online' }), '/agents?f=online&q=dal&sort=site');
    assert.equal(viewLink(v, { q: '' }), '/agents?f=offline&sort=site');
  });

  it('round-trips: the view a link describes is the view that made it', () => {
    const v = view({ filter: 'attention', q: 'a b&c', sort: 'version', dir: 'desc', page: 2 });
    const params = new URL(viewLink(v), 'http://x').searchParams;
    assert.deepEqual(
      viewFrom((n) => params.get(n) ?? ''),
      v,
    );
  });
});
