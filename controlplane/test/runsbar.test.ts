import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runsTable } from '../src/pages.runblocks';
import { assertHas, assertLacks } from './dom';

const row = (i: number, status: string) =>
  ({
    uid: `u${i}`,
    ts: new Date(Date.now() - i * 60000),
    agent_id: 'a',
    status,
    duration_ms: 100,
    error: null,
  }) as never;

describe('the runs of a check', () => {
  it('offers the latest few, the rest, and the failed ones', () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(i, i % 5 === 0 ? 'failed' : 'passed'));
    const html = String(runsTable(rows, false, undefined, 10));
    assertHas(html, '[data-runsbar][data-limit="10"] [data-showall]', /Show all 25/);
    assertHas(html, '[data-failedonly]');
    assert.equal(
      (html.match(/<tr data-status=/g) ?? []).length,
      25,
      'every run is in the page for the filter to use',
    );
  });
  it('shows no bar for a short list or an unlimited table', () => {
    assertLacks(String(runsTable([row(0, 'passed')], false)), '[data-runsbar]');
    assertHas(String(runsTable([row(0, 'passed')], false, undefined, 10)), '[data-runsbar]');
    assertLacks(String(runsTable([row(0, 'passed')], false, undefined, 10)), '[data-showall]');
  });
});
