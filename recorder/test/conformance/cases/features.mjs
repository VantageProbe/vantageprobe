// The parts of a page a recorder has to reach beyond plain elements (offline pages): shadow DOM, frames, hover, drag and drop, files, new tabs, elements that are
// thrown away and made again, and look-alike targets.
export default [
  { id: 'shadow-dom-second-card', area: 'shadow dom',
    url: (e) => `${e.fx}/shadow-card`,
    record: async (r) => {
      const card = r.page.locator('profile-card').nth(1);
      await card.locator('.note').click(); await r.page.keyboard.type('hi');
      await card.locator('.follow').click();
    },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=#following'], value: 'Following: Lead / hi' }],
    expect: { actions: ['goto', 'fill', 'click', 'assertText'] } },
  { id: 'iframes-named-titled-unnamed-nested', area: 'iframes',
    url: (e) => `${e.fx}/frames`,
    record: async (r) => {
      const pay = r.page.frameLocator('iframe[name=pay]');
      await pay.getByLabel('Card number').click(); await r.page.keyboard.type('4242');
      await pay.getByRole('button', { name: 'Pay now' }).click();
      await pay.frameLocator('iframe[name=three-ds]').getByRole('button', { name: 'Approve payment' }).click();
      const news = r.page.frameLocator('iframe[title=Newsletter]');
      await news.getByLabel('Email').click(); await r.page.keyboard.type('ana@corp.example');
      await news.getByRole('button', { name: 'Subscribe' }).click();
      await r.page.frameLocator('iframe').nth(2).getByRole('button').click();
    },
    expect: { actions: ['goto', 'fill', 'click', 'click', 'fill', 'click', 'click'],
      first: { 1: /^frame=iframe\[name="pay"\] >>> role=textbox/, 3: /^frame=iframe\[name="pay"\] >>> frame=iframe\[name="three-ds"\] >>> role=button/, 4: /^frame=iframe\[title="Newsletter"\] >>> role=textbox/, 6: /^frame=iframe >> nth=2 >>> role=button/ } },
    evidence: (_g, _d, _res, env) => { for (const h of ['paid:4242', '3ds']) if (!env.hits.includes(h)) throw new Error(`the frame never received ${h}: ${env.hits}`); } },
  { id: 'hover-reveals-menu-and-tooltip', area: 'hover',
    url: (e) => `${e.fx}/hover-menu`,
    record: async (r) => {
      await r.hover(r.page.getByRole('button', { name: 'Account' }));
      await r.page.getByRole('button', { name: 'Sign out' }).click();
      await r.hover(r.page.getByRole('button', { name: 'Shipping info' }));
    },
    finish: (s) => [...s, { action: 'assertText', targets: ['role=tooltip'], value: 'Free shipping over 200' }, { action: 'assertText', targets: ['css=#r'], value: 'Chose Sign out' }],
    expect: { actions: ['goto', 'hover', 'click', 'hover', 'assertText', 'assertText'] } },
  { id: 'drag-native-and-pointer', area: 'drag and drop',
    url: (e) => `${e.fx}/drag`,
    record: async (r) => {
      await r.page.locator('#src').dragTo(r.page.locator('#dst'));
      await r.page.locator('.row').nth(0).dragTo(r.page.locator('.row').nth(2));
    },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=#r'], value: 'Dropped' }, { action: 'assertText', targets: ['css=#order'], value: 'Second, Third, First' }],
    expect: { actions: ['goto', 'dragTo', 'dragTo', 'assertText', 'assertText'] } },
  { id: 'file-chosen', area: 'file upload',
    url: (e) => `${e.fx}/upload`,
    files: { 'files/photo.md': 'x' },
    record: async (r) => {
      const [chooser] = await Promise.all([r.page.waitForEvent('filechooser'), r.page.getByText('Choose a photo').click()]);
      await chooser.setFiles(r.file('photo.md'));
    },
    finish: (s) => [...s.filter((x) => x.action !== 'click'), { action: 'assertText', targets: ['css=#out'], value: 'Chosen photo.md' }],
    expect: { actions: ['goto', 'upload'] },
    evidence: (_g, _d, res) => { if (res.steps.find((x) => x.action === 'upload')?.value !== 'files/photo.md') throw new Error(`the upload step is ${JSON.stringify(res.steps)}`); } },
  { id: 'link-opens-new-tab', area: 'new tabs',
    url: (e) => `${e.fx}/popups`,
    // what the recorder follows in the one page it shows is a new tab in the deployed run, which the steps after it must follow too
    record: async (r) => { await r.page.getByRole('link', { name: 'Open the article' }).click(); await r.page.waitForLoadState('domcontentloaded'); await r.page.getByRole('button', { name: 'Like' }).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['role=button[name="Article liked"]'], value: 'Article liked' }] },
  { id: 'popup-sign-in-and-back', area: 'new tabs',
    url: (e) => `${e.fx}/popups`,
    // a sign-in window: steps go to it, and when it closes itself they are back on the page that opened it
    steps: (e) => [
      { action: 'goto', value: `${e.fx}/popups` },
      { action: 'click', name: 'Sign in', targets: ['role=button[name="Sign in with Acme"]'] },
      { action: 'fill', name: 'Email', targets: ['label=Email'], value: 'ana@corp.example' },
      { action: 'click', name: 'Continue', targets: ['role=button[name="Continue"]'] },
      { action: 'assertText', targets: ['css=#who'], value: 'Signed in as ana@corp.example' },
    ] },
  { id: 'recreated-element', area: 'detached elements',
    url: (e) => `${e.fx}/recreated`,
    record: async (r) => { for (let i = 0; i < 3; i++) { await r.page.getByRole('button', { name: 'Add' }).click(); await r.page.waitForTimeout(150); } },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=#n'], value: 'Count 3' }],
    expect: { actions: ['goto', 'click', 'click', 'click', 'assertText'] } },
  { id: 'look-alike-buttons-and-hidden-twin', area: 'duplicate targets',
    url: (e) => `${e.fx}/dup`,
    record: async (r) => { await r.page.getByRole('button', { name: 'Book' }).nth(1).click(); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=#r'], value: 'B' }],
    expect: { first: { 1: /^role=button\[name="Book"\] >> nth=1$/ } } },
];
