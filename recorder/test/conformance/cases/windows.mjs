// More than one page (playwright-playground.com)
export default [
  { id: 'pg-link-opens-new-tab', area: 'new tabs', network: true, url: (e) => `${e.pg}/dialogs/windows`,
    record: async (r) => { await r.page.getByRole('link', { name: 'Sales report' }).click(); await r.page.waitForTimeout(800); },
    finish: (s) => [...s, { action: 'waitText', value: 'Sales' }] },
  { id: 'pg-popup-sign-in', area: 'new tabs', network: true, url: (e) => `${e.pg}/dialogs/windows`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Sign in with Acme ID' }).click(); await r.page.waitForTimeout(800); } },
];
