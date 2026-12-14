import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { msText, ruleCondition, ruleLimit } from '../src/pages.alerts';

describe('rule limits read the way people say them', () => {
  it('writes milliseconds as seconds once they reach a second', () => {
    assert.equal(msText(800), '800 ms');
    assert.equal(msText(24000), '24 s');
    assert.equal(msText(1500), '1.5 s');
  });
  it('uses that in the rule sentence and next to a reading', () => {
    const r = { kind: 'duration_over_ms', consecutive: 3, threshold: 24000, min_agents: null };
    assert.equal(ruleCondition(r as never), 'takes over 24 s for 3 runs');
    assert.equal(ruleLimit(r as never), 'limit 24 s');
    assert.equal(
      ruleCondition({ ...r, kind: 'lcp_over_ms', threshold: 2500 } as never),
      'has Largest Contentful Paint over 2.5 s for 3 runs',
    );
    assert.equal(ruleLimit({ kind: 'dest_loss_over_pct', threshold: 15 } as never), 'limit 15%');
  });
});
