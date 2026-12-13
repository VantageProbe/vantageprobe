// Basic controls on playwright-playground.com
export default [
  {
    id: 'checkboxes', area: 'basic controls', network: true,
    url: (e) => `${e.pg}/basic/checkboxes`,
    record: async (r) => { await r.page.getByLabel('Subscribe to newsletter').check(); await r.page.getByLabel('Accept terms and conditions').check(); },
    finish: (steps) => [...steps, { action: 'assertText', targets: ['css=main'], value: 'Terms: checked' }],
    expect: { actions: ['goto', 'check', 'check'] },
  },
  {
    id: 'shop-nth', area: 'duplicate targets', network: true,
    url: (e) => `${e.pg}/shop`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Add to cart' }).nth(1).click(); },
    finish: (steps) => [...steps, { action: 'waitText', value: 'Cart (1)' }],
    expect: { first: { 1: /^role=button\[name="Add to cart"\] >> nth=1$/ } },
  },
];
