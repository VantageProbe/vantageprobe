// Each case here is a bug the conformance suite (or a person) found, reduced to the smallest page that shows it. They run offline and stay in CI, so a fix for
// one site hardens the recorder for every site. Say in a comment where it was found.
const optionMenu = (keep) => ({
  area: 'regressions',
  url: (e) => `${e.fx}/option-menu?keep=${keep}`,
  record: async (r) => {
    await r.page.getByRole('combobox').click();
    await r.page.keyboard.type('Un', { delay: 60 });
    await r.page.getByRole('option', { name: 'United States' }).click();
  },
  finish: (s) => [...s, { action: 'assertText', targets: ['css=#chosen'], value: 'Chosen: United States' }],
  // the typed text is what was typed ("Un"), not what the page wrote into the field afterwards, and the click is on the option that was pressed
  expect: { actions: ['goto', 'fill', 'click', 'assertText'], first: { 1: /^role=combobox/, 2: /^role=option\[name="United States"\]$/ } },
  evidence: (_got, _data, res) => {
    if (res.steps[1].value !== 'Un') throw new Error(`the typed text was recorded as ${JSON.stringify(res.steps[1].value)}`);
    if (res.steps.filter((s) => s.action === 'fill').length !== 1) throw new Error('the field was recorded more than once');
  },
});
export default [
  // found on playwright-playground.com /forms/autocomplete: the option picks itself on mousedown, rewrites the field, and is removed before the click
  { id: 'option-chosen-on-mousedown-removed', ...optionMenu(0) },
  // the same, where the option only stays in the page hidden: the click lands on whatever is behind it
  { id: 'option-chosen-on-mousedown-hidden', ...optionMenu(1) },
];
