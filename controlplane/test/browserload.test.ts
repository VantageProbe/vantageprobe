import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentWarnings, browserBusy } from '../src/agenthealth';

test("browser checks add up to a share of the agent's time", () => {
  assert.equal(browserBusy([]), 0);
  assert.equal(browserBusy([{ interval_seconds: 60, avg_ms: 30000 }]), 0.5);
  assert.equal(browserBusy([{ interval_seconds: 100, avg_ms: null }]), 0.4);
});

const base = {
  health: { clock_skew_ms: null, spool_depth: 0, spool_oldest_s: 0, tools: {} } as never,
  version: null,
  controlVersion: '1.0.0',
  needs: new Set<string>(),
  browserWanted: true,
  browserRuns: true,
};

test('an agent asked for more than it can run is warned about', () => {
  assert.equal(agentWarnings({ ...base, browserBusy: 0.5 }).length, 0);
  const w = agentWarnings({ ...base, browserBusy: 1.3 });
  assert.equal(w[0]?.level, 'bad');
  assert.match(w[0].text, /130%/);
  assert.equal(agentWarnings({ ...base, browserBusy: 0.85 })[0]?.level, 'warn');
});
