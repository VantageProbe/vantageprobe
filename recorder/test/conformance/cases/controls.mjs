// Controls a person uses every day (playwright-playground.com): buttons, inputs, radios, native and custom drop-downs, the keyboard, hover-only content
export default [
  { id: 'dropdown-native', area: 'basic controls', network: true, url: (e) => `${e.pg}/basic/dropdown`,
    record: async (r) => { await r.chooseNative(r.page.locator('select').first(), 'Germany'); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Selected country: Germany' }],
    expect: { actions: ['goto', 'select'] } },
  { id: 'dropdown-custom', area: 'basic controls', network: true, url: (e) => `${e.pg}/basic/dropdown`,
    record: async (r) => { await r.page.getByRole('button', { name: /Choose a size/ }).click(); await r.page.getByRole('option', { name: 'Large' }).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Selected size: Large' }] },
  { id: 'radio-buttons', area: 'basic controls', network: true, url: (e) => `${e.pg}/basic/radio-buttons`,
    record: async (r) => { await r.page.getByLabel('Safari').check(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Selected browser: Safari' }] },
  { id: 'inputs-and-secret', area: 'basic controls', network: true, url: (e) => `${e.pg}/basic/inputs`,
    record: async (r) => {
      await r.page.getByPlaceholder('Enter username').click(); await r.page.keyboard.type('ana');
      await r.page.getByPlaceholder('Enter password').click(); await r.page.keyboard.type('hunter2');
    },
    // a typed password is never in the steps; the deployed run is given the secret
    evidence: (_g, _d, res) => { if (JSON.stringify(res.steps).includes('hunter2')) throw new Error('a typed password was recorded in the steps'); },
    // the live browser has no secrets of its own (a documented limit), so the session is given this one to run the step at all
    agent: { env: { VANTAGEPROBE_SECRET_PASSWORD: 'hunter2' } }, sessionEnv: { VANTAGEPROBE_SECRET_PASSWORD: 'hunter2' } },
  { id: 'double-click', area: 'basic controls', network: true, url: (e) => `${e.pg}/basic/buttons`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Double click me' }).dblclick(); },
    expect: { actions: ['goto', 'dblclick'] } },
  { id: 'keyboard-typing-and-tab', area: 'keyboard', network: true, url: (e) => `${e.pg}/keyboard/actions`,
    record: async (r) => { await r.page.getByPlaceholder('Type here...').click(); await r.page.keyboard.type('hello'); await r.page.keyboard.press('Tab'); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Current value: hello' }] },
  { id: 'hover-menu', area: 'hover', network: true, url: (e) => `${e.pg}/basic/hover`,
    // the menu exists only while the pointer is over its button: the click on an option needs the hover before it
    record: async (r) => { await r.hover(r.page.getByRole('button', { name: 'Move mouse here' })); await r.page.getByRole('button', { name: 'Option 2' }).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Menu choice: Option 2' }],
    expect: { actions: ['goto', 'hover', 'click'] } },
  { id: 'hover-tooltip', area: 'hover', network: true, url: (e) => `${e.pg}/basic/hover`,
    record: async (r) => { await r.hover(r.page.getByRole('button', { name: 'Shipping info' })); },
    finish: (s) => [...s, { action: 'assertText', targets: ['role=tooltip'], value: 'Free shipping on orders over 200 PLN' }],
    expect: { actions: ['goto', 'hover'] } },
];
