// Web components (playwright-playground.com)
export default [
  { id: 'open-shadow-root', area: 'shadow dom', network: true, url: (e) => `${e.pg}/content/shadow-dom`,
    record: async (r) => { await r.page.getByRole('button', { name: /Follow/ }).first().click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Following: Ada Lovelace' }],
    expect: { actions: ['goto', 'click'] } },
];
