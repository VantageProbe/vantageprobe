// Documents inside documents (playwright-playground.com)
export default [
  { id: 'iframe-form', area: 'iframes', network: true, url: (e) => `${e.pg}/frames/iframe`,
    record: async (r) => { await r.page.frameLocator('iframe').nth(1).getByLabel('Email').click(); await r.page.keyboard.type('ana@corp.example'); await r.page.frameLocator('iframe').nth(1).getByRole('button', { name: 'Subscribe' }).click(); },
    expect: { actions: ['goto', 'fill', 'click'] } },
  { id: 'nested-iframe', area: 'iframes', network: true, url: (e) => `${e.pg}/frames/nested`,
    // a store frame with a reviews frame inside it, a named payment frame, and a terms frame with no name
    record: async (r) => {
      const reviews = r.page.frameLocator('iframe[src*="embeds/store"]').frameLocator('iframe');
      await reviews.getByLabel('Your review').click(); await r.page.keyboard.type('Great');
      await reviews.getByRole('button', { name: 'Post review' }).click();
      const pay = r.page.frameLocator('iframe[name=pay-basic]');
      await pay.getByLabel('Card number').click(); await r.page.keyboard.type('4242');
      await pay.getByRole('button', { name: 'Pay' }).click();
      await r.page.frameLocator('iframe[src*="embeds/terms"]').getByLabel('I accept the terms').check();
    },
    expect: { actions: ['goto', 'fill', 'click', 'fill', 'click', 'check'] } },
];
