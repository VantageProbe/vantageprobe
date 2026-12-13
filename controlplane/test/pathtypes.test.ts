import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PATH_TYPES, jobConfig } from '../src/browsersettings';

// The agent decides which checks measure a path (agent/networkpath.go) and the control plane decides which jobs are told to
// (PATH_TYPES). Two lists of the same names drift apart without anyone noticing, so this reads the agent's and compares.
describe('the check types that get a network path', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'agent', 'networkpath.go'),
    'utf8',
  );
  const body = /var pathCheckTypes = map\[string\]int\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  const agentTypes = [...body.matchAll(/"([a-z0-9]+)":/g)].map((m) => m[1]).sort();

  it('are the same on the agent and the control plane', () => {
    assert.ok(agentTypes.length > 10, 'the agent list was found');
    assert.deepEqual([...PATH_TYPES].sort(), agentTypes);
  });

  it('switch the path on for each of them, and for no other type', () => {
    for (const t of PATH_TYPES) assert.equal(jobConfig(t, {}, null).network_path, true, t);
    for (const t of ['bgp', 'domain', 'traceroute', 'a2a', 'perf'])
      assert.equal(jobConfig(t, {}, null).network_path, undefined, t);
    assert.equal(
      jobConfig('ssh', { network_path: false }, null).network_path,
      false,
      'a check can still turn it off',
    );
  });
});
