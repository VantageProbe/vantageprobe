// Steps beyond clicking and typing (offline page): a code from an authenticator app, a list that allows several choices, a downloaded file. The code is
// recorded as a step that makes it from the key when the test runs (a typed code is useless a minute later), and the run on the agent sends a fresh one.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { totp } = await import(path.join(here, '..', '..', '..', '..', 'tests', 'vantageprobe-steps.ts'));
const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';   // the RFC 6238 test key

export default [
  { id: 'one-time-code-from-a-key', area: 'two-step sign-in',
    url: (e) => `${e.fx}/extras`,
    record: async (r) => {
      await r.page.getByLabel('Verification code').click(); await r.page.keyboard.type('123456');
      await r.page.getByRole('button', { name: 'Verify' }).click();
    },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=#sent'], value: 'Code sent' }],
    expect: { actions: ['goto', 'totp', 'click', 'assertText'] },
    evidence: (_g, _d, res, env) => {
      if (JSON.stringify(res.steps).includes('123456')) throw new Error('the typed code was kept in the steps');
      // the deployed runs end well before the evidence is read in a full suite: any code of the last hour is one the run worked out itself (the typed 123456 is not)
      const now = Date.now();
      const fresh = Array.from({ length: 120 }, (_, i) => 'code:' + totp(KEY, now - i * 30_000).code);
      if (!env.hits.some((h) => fresh.includes(h))) throw new Error(`no current code reached the page: ${env.hits}`);
    },
    agent: { env: { VANTAGEPROBE_SECRET_MFA_KEY: KEY } }, sessionEnv: { VANTAGEPROBE_SECRET_MFA_KEY: KEY } },
  { id: 'several-choices-in-one-list', area: 'basic controls',
    url: (e) => `${e.fx}/extras`,
    record: async (r) => {
      const box = async (n) => { const b = await r.page.locator('#regions option').nth(n).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
      const [x0, y0] = await box(0); await r.page.mouse.click(x0, y0);
      const [x2, y2] = await box(2); await r.page.keyboard.down('Control'); await r.page.mouse.click(x2, y2); await r.page.keyboard.up('Control');
    },
    finish: (s) => [...s.slice(0, 1), s[s.length - 1], { action: 'assertText', targets: ['css=#chosen'], value: 'Chosen: Europe, Americas' }],
    expect: { actions: ['goto', 'select', 'assertText'] },
    evidence: (_g, _d, res) => { const sel = res.steps.find((x) => x.action === 'select'); if (sel?.value !== 'Europe\nAmericas') throw new Error(`the list step is ${JSON.stringify(sel)}`); } },
  { id: 'file-downloaded', area: 'downloads',
    url: (e) => `${e.fx}/extras`,
    record: async (r) => { await r.page.getByRole('link', { name: 'Export orders' }).click(); },
    finish: (s) => [...s, { action: 'assertDownload', value: '.csv' }],
    expect: { actions: ['goto', 'click', 'assertDownload'] } },
];
