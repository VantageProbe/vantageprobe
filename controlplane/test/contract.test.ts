import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAdditionShape,
  checkResultShape,
  resultSchema,
  resultViolations,
} from '../src/contract';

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
    path_pending: true,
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

test('what follows a result matches the contract too', () => {
  const check = (body: unknown) => checkAdditionShape(body, () => {});
  const adds = {
    path_target: 'example.com',
    path_measured_at: '2026-01-01T00:00:00Z',
    path_note: '',
    path_jitter_ms: 0.4,
    hops: [],
    multipath: {},
    proxy: { used: true },
    a_field_from_a_newer_agent: 1,
  };
  assert.equal(check({ job_id: 7, adds }), null);
  assert.equal(check({ job_id: 7, adds: {} }), null);
  const before = resultViolations();
  for (const wrong of [
    { adds },
    { job_id: 7 },
    { job_id: '7', adds },
    { job_id: 7, adds: [] },
    { job_id: 7, adds: { hops: {} } },
    { job_id: 7, adds: { path_jitter_ms: 'low' } },
  ])
    assert.ok(check(wrong), JSON.stringify(wrong));
  assert.equal(resultViolations() - before, 6);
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
    'path_pending',
  ])
    assert.ok(props.includes(f), f);
});
