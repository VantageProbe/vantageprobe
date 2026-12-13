import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkSettings } from '../src/pages.checksettings';
import type { CheckRow } from '../src/dbtypes';

const check = (over: Partial<CheckRow>): CheckRow =>
  ({
    id: 'c1',
    name: 'Shop',
    type: 'http',
    target: 'https://x.test',
    interval_seconds: 900,
    timeout_seconds: 120,
    enabled: true,
    all_agents: true,
    group_name: 'Storefront',
    tags: ['prod'],
    slug: 'shop',
    config: {},
    ...over,
  }) as unknown as CheckRow;

// The Settings tab of a check says what it is set to in the form's words and groups, never its stored keys.
describe('a check’s Settings tab', () => {
  it('uses the words of the form, readable times, and a way to change each group', () => {
    const out = String(
      checkSettings(
        check({
          config: { retries: 1, retry_delay_seconds: 10, degraded_ms: 24000, expect_status: '200' },
        }),
        {},
        'every agent',
        true,
      ),
    );
    for (const words of ['When and where it runs', 'How it checks', 'If it fails', 'Organising'])
      assert.ok(out.includes(words), words);
    assert.match(out, /15 minutes/);
    assert.match(out, /Marked degraded above<\/dt><dd>24 s/);
    assert.match(out, /Wait between tries<\/dt><dd>10 s/);
    assert.match(out, /Expected status<\/dt><dd>200/);
    assert.doesNotMatch(out, /degraded ms|retry delay seconds|900s/);
    assert.match(out, /href="\/checks\/c1\/edit#rel"/);
  });

  it('never shows what may be a credential, and offers no change to someone who may not edit', () => {
    const out = String(
      checkSettings(
        check({ config: { auth_password: 'hunter2', bearer_token: '{{secret.T}}' } }),
        {},
        'every agent',
        false,
      ),
    );
    assert.doesNotMatch(out, /hunter2|secret\.T/);
    assert.doesNotMatch(out, /Change<\/a>/);
  });

  it('lists what the check uses and the browser settings in effect in Settings, not on the page above', () => {
    const out = String(
      checkSettings(
        check({ type: 'browser', config: { spec: 'a.spec.ts' } }),
        { uses: 'USES-ROW', origin: 'ORIGIN-TABLE', limits: 'LIMITS-PANEL' },
        'x',
        true,
      ),
    );
    assert.match(out, /What it uses[\s\S]*USES-ROW/);
    assert.match(out, /Browser settings[\s\S]*ORIGIN-TABLE[\s\S]*LIMITS-PANEL/);
    // the test is shown once, with the uses, where it says whether it exists
    assert.doesNotMatch(out, /<dt>Test<\/dt>/);
  });

  it('sends a browser check’s settings to the team defaults when it changes none', () => {
    const out = String(
      checkSettings(check({ type: 'browser', config: { spec: 'a.spec.ts' } }), {}, 'x', true),
    );
    assert.match(out, /Browser settings/);
    assert.match(out, /href="\/tests\/defaults"/);
    assert.match(out, /Test<\/dt><dd>a.spec.ts/);
  });
});

describe('what a check needs that does not exist', () => {
  it('is said once at the top, naming each, with the way to what the check uses', async () => {
    const { missingBanner } = await import('../src/pages.checkdetail');
    const use = (name: string, defined: boolean) => ({ name, defined });
    assert.equal(
      String(
        missingBanner({ test: use('a.spec.ts', true), vars: [], secrets: [], proxy: null } as any),
      ),
      '',
    );
    const out = String(
      missingBanner({
        test: use('a.spec.ts', false),
        vars: [use('baseUrl', true)],
        secrets: [use('API_TOKEN', false)],
        proxy: null,
      } as any),
    );
    assert.match(out, /the test a\.spec\.ts and the secret API_TOKEN\. Runs that need them fail/);
    assert.doesNotMatch(out, /baseUrl/);
    assert.match(out, /href="#settings"/);
  });
});
