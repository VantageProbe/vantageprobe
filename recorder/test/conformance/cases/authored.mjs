// Every action, assertion and wait, written the way the editor writes them, on an offline page: waits, variables, a captured value, screenshots, groups, retries,
// optional steps and a dialog that only sometimes shows. Each goes through ◎, ▶, ▶▶, save, deploy and the agent runner like a recorded one.
const kitchen = (e, query = '') => `${e.fx}/kitchen${query}`;
const ok = (id, area, steps, extra = {}) => ({ id, area, url: (e) => kitchen(e, extra.query ?? ''), steps: (e) => [{ action: 'goto', value: kitchen(e, extra.query ?? '') }, ...steps(e)], ...extra });
export default [
  ok('fill-select-check-press', 'every action', () => [
    { action: 'fill', name: 'Email', targets: ['label=Email'], value: 'ana@corp.example' },
    { action: 'select', name: 'Plan', targets: ['label=Plan'], value: 'Pro' },
    { action: 'check', name: 'Terms', targets: ['label=I agree to the terms'] },
    { action: 'check', name: 'Large', targets: ['label=Large'] },
    { action: 'fill', name: 'Keys', targets: ['label=Type here'], value: 'abc' },
    { action: 'press', name: 'Enter', targets: ['label=Type here'], value: 'Enter' },
    { action: 'assertText', targets: ['css=#keys-out'], value: 'Entered abc' },
    { action: 'assertValue', targets: ['label=Email'], value: 'ana@corp.example' },
    { action: 'assertSelected', targets: ['label=Plan'], value: 'Pro' },
    { action: 'assertChecked', targets: ['label=I agree to the terms'] },
    { action: 'assertUnchecked', targets: ['label=Small'] },
    { action: 'uncheck', name: 'Terms', targets: ['label=I agree to the terms'] },
    { action: 'assertUnchecked', targets: ['label=I agree to the terms'] },
  ], { query: '?nobanner' }),
  ok('waits-and-states', 'waits', () => [
    { action: 'assertDisabled', targets: ['role=button[name="Continue"]'], timeout: 1 },
    { action: 'waitEnabled', targets: ['role=button[name="Continue"]'], timeout: 5 },
    { action: 'assertEnabled', targets: ['role=button[name="Continue"]'] },
    { action: 'click', targets: ['role=button[name="Continue"]'] },
    { action: 'waitText', value: 'Continued', timeout: 3 },
    { action: 'waitVisible', targets: ['role=button[name="Later"]'], timeout: 5 },
    { action: 'click', targets: ['role=button[name="Later"]'] },
    { action: 'assertText', targets: ['role=button[name="Later done"]'], value: 'Later done' },
    { action: 'click', targets: ['role=button[name="Remove me"]'] },
    { action: 'waitHidden', targets: ['css=#gone-btn'], timeout: 3 },
    { action: 'assertHidden', targets: ['css=#gone-btn'] },
    { action: 'waitMs', value: '150' },
    { action: 'assertUrl', value: '/kitchen' },
    { action: 'waitUrl', value: '/kitchen', timeout: 3 },
  ], { query: '?nobanner' }),
  ok('dismiss-if-present-shows', 'conditional steps', () => [
    { action: 'dismissIfPresent', name: 'Cookie banner', targets: ['role=button[name="Accept cookies"]'], timeout: 3 },
    { action: 'assertHidden', targets: ['text=We use cookies'] },
  ], { evidence: (_g, _d, res, env) => {} }),
  ok('dismiss-if-present-absent', 'conditional steps', () => [
    { action: 'dismissIfPresent', name: 'Cookie banner', targets: ['role=button[name="Accept cookies"]'], timeout: 1 },
    { action: 'assertVisible', targets: ['role=heading[name="Kitchen sink"]'] },
  ], { query: '?nobanner' }),
  ok('optional-and-retries', 'conditional steps', () => [
    { action: 'click', name: 'Maybe', targets: ['css=#not-there'], timeout: 0.5, optional: true },
    { action: 'click', name: 'Eventually', targets: ['role=button[name="Later"]'], timeout: 0.6, retries: 3 },
    { action: 'assertText', targets: ['role=button[name="Later done"]'], value: 'Later done' },
  ], { query: '?nobanner' }),
  ok('variables-secrets-capture', 'variables', () => [
    { action: 'fill', name: 'Email', targets: ['label=Email'], value: '{{var.account}}' },
    { action: 'fill', name: 'Password', targets: ['label=Password'], value: '{{secret.PASSWORD}}' },
    { action: 'capture', name: 'order', targets: ['css=#order'], value: 'ORDER' },
    { action: 'fill', name: 'Reference', targets: ['label=Reference'], value: '{{capture.ORDER}}' },
    { action: 'assertValue', targets: ['label=Reference'], value: 'Order #4821' },
    { action: 'click', name: 'Save', targets: ['role=button[name="Save"]'] },
    { action: 'assertText', targets: ['css=#stat'], value: 'Saved ana@corp.example' },
  ], { query: '?nobanner', agent: { env: { VANTAGEPROBE_VAR_account: 'ana@corp.example', VANTAGEPROBE_SECRET_PASSWORD: 's3cret' } }, sessionEnv: { VANTAGEPROBE_VAR_account: 'ana@corp.example', VANTAGEPROBE_SECRET_PASSWORD: 's3cret' },
    // the secret reaches the page, and only the placeholder is in what was saved
    evidence: (_g, _d, res, env) => {
      if (JSON.stringify(res.saved).includes('s3cret')) throw new Error('the secret is in the saved steps');
      if (!env.hits.includes('saved:ana@corp.example:s3cret')) throw new Error(`the page did not receive the values: ${env.hits}`);
    } }),
  ok('screenshots-and-groups', 'groups and evidence', () => [
    { action: 'fill', name: 'Email', targets: ['label=Email'], value: 'ana@corp.example', group: 'Sign up' },
    { action: 'select', name: 'Plan', targets: ['label=Plan'], value: 'Team', group: 'Sign up' },
    { action: 'screenshot', name: 'Form filled', group: 'Sign up' },
    { action: 'click', name: 'Save', targets: ['role=button[name="Save"]'], group: 'Submit', shot: true },
    { action: 'assertText', targets: ['css=#stat'], value: 'Saved ana@corp.example Team', group: 'Submit' },
  ], { query: '?nobanner', // no screenshot setting: what the test asks for is kept by default, and the picture it took is among the files
    evidence: (g0, data) => {
      const shots = (g0.files ?? []).filter((f) => /\.png$/i.test(f));
      if (shots.length < 2) throw new Error(`the screenshots the test asked for were not kept: ${JSON.stringify(g0.files)}`);
      const g = Object.fromEntries((data.groups ?? []).map((x) => [x.group, x.steps]));
      if (g['Sign up'] !== 3 || g['Submit'] !== 2) throw new Error(`groups were reported as ${JSON.stringify(data.groups)}`);
    } }),
  ok('failing-step-leaves-evidence', 'groups and evidence', () => [
    { action: 'click', name: 'Nothing here', targets: ['role=button[name="Does not exist"]'], timeout: 1 },
  ], { query: '?nobanner', expectFail: /Does not exist|locator|Timeout/i, allowFail: true }),
];
