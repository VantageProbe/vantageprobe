import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkResultShape, resultSchema, resultViolations } from '../src/contract';

const ok = { job_id: 7, status: 'passed', started_at: '2026-01-01T00:00:00Z', duration_ms: 120 };

test('a result an agent really sends matches the contract', () => {
  const full = {
    ...ok,
    raw_status: 'passed',
    clock_offset_ms: -3,
    retries: 1,
    error: '',
    steps: { open: 10 },
    navigation: { 'https://x/': { lcpMs: 1 } },
    network: { requests: 3 },
    console: { errors: [] },
    requests: [{ url: 'https://x/' }],
    data: { hops: [] },
    has_artifacts: true,
    a_field_from_a_newer_agent: 1,
  };
  assert.equal(
    checkResultShape(full, () => {}),
    null,
  );
  assert.equal(
    checkResultShape(ok, () => {}),
    null,
  );
});

test('a wrong shape is reported, counted and logged once', () => {
  const logs: string[] = [];
  const before = resultViolations();
  assert.match(
    checkResultShape({ ...ok, duration_ms: 'fast' }, (m) => logs.push(m)) ?? '',
    /duration_ms/,
  );
  checkResultShape({ ...ok, duration_ms: 'fast' }, (m) => logs.push(m));
  assert.equal(resultViolations() - before, 2);
  assert.equal(logs.length, 1);
  assert.ok(checkResultShape({ status: 'passed' }, () => {}));
  assert.ok(checkResultShape({ ...ok, status: 'weird' }, () => {}));
});

test('the schema names every field the control plane reads from a result', () => {
  const props = Object.keys((resultSchema() as { properties: object }).properties);
  for (const f of [
    'job_id',
    'status',
    'started_at',
    'duration_ms',
    'error',
    'steps',
    'navigation',
    'network',
    'console',
    'requests',
    'data',
    'retries',
    'has_artifacts',
    'raw_status',
    'clock_offset_ms',
  ])
    assert.ok(props.includes(f), f);
});
