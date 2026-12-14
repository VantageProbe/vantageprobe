// Autocomplete, modals and overlays (playwright-playground.com)
export default [
  { id: 'autocomplete-local', area: 'autocomplete', network: true, url: (e) => `${e.pg}/forms/autocomplete`,
    record: async (r) => { await r.page.getByRole('combobox').first().click(); await r.page.keyboard.type('Un', { delay: 70 }); await r.page.getByRole('option', { name: 'United States' }).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Selected country: United States' }],
    expect: { actions: ['goto', 'fill', 'click'] } },
  { id: 'autocomplete-server', area: 'autocomplete', network: true, url: (e) => `${e.pg}/forms/autocomplete`,
    record: async (r) => { await r.page.getByRole('combobox').nth(1).click(); await r.page.keyboard.type('Lon', { delay: 70 }); await r.page.getByRole('option', { name: 'London, United Kingdom' }).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Selected city: London, United Kingdom' }] },
  { id: 'native-dialog', area: 'modals', network: true, url: (e) => `${e.pg}/dialogs/modal`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Rename project' }).click(); await r.page.getByLabel('Project name').click(); await r.page.keyboard.type('Zeus'); await r.page.getByRole('button', { name: 'Save' }).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Zeus' }] },
  { id: 'custom-modal', area: 'modals', network: true, url: (e) => `${e.pg}/dialogs/modal`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Invite teammate' }).click(); } },
  { id: 'modal-over-modal', area: 'modals', network: true, url: (e) => `${e.pg}/dialogs/modal`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Edit post' }).click(); } },
];
