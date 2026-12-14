// Cases recorded through the real recording session (agent/record.mjs), the way the app does it: a mouse and a keyboard in the picture, found by where the elements are,
// then Finish. They cover what only that path has: checks made on something inside an iframe, popups that stay their own page, and the guarantee that nothing typed
// is lost when the recording ends.
const kitchen = (e) => `${e.fx}/kitchen?nobanner`;
export default [
  { id: 'checks-inside-iframes', area: 'session recording',
    url: (e) => `${e.fx}/frames`,
    recordSession: async (s) => {
      const pay = 'frame=iframe[name="pay"] >>> ';
      await s.click(`${pay}label=Card number`);
      await s.type('4242');
      await s.click(`${pay}role=button[name="Pay now"]`);
      await s.check('text', `${pay}css=#out`);
      await s.check('value', `${pay}label=Card number`);
      await s.check('visible', `${pay}frame=iframe[name="three-ds"] >>> role=button[name="Approve payment"]`);
    },
    expect: { actions: ['goto', 'fill', 'click', 'assertText', 'assertValue', 'assertVisible'],
      first: { 3: /^frame=iframe\[name="pay"\] >>> (text|css)=/, 4: /^frame=iframe\[name="pay"\] >>> role=textbox\[name="Card number"\]$/, 5: /^frame=iframe\[name="pay"\] >>> frame=iframe\[name="three-ds"\] >>> role=button/ } },
    evidence: (_g, _d, res) => {
      const text = res.steps.find((x) => x.action === 'assertText');
      if (text?.value !== 'Paid 4242') throw new Error(`the check of the frame's text is ${JSON.stringify(text)}`);
    } },
  { id: 'popup-sign-in-recorded', area: 'session recording',
    url: (e) => `${e.fx}/popups`,
    // a sign-in window the person works in: it stays its own page while it is open, and closing itself brings them back
    recordSession: async (s) => {
      await s.click('role=button[name="Sign in with Acme"]');
      await s.waitUrl(/popup-signin/);
      await s.click('label=Email');
      await s.type('ana@corp.example');
      await s.click('role=button[name="Continue"]');
      await s.waitUrl(/\/popups$/);
      await s.check('text', 'css=#who');
    },
    expect: { actions: ['goto', 'click', 'fill', 'click', 'assertText'] },
    evidence: (_g, _d, res) => {
      if (res.steps.find((x) => x.action === 'assertText')?.value !== 'Signed in as ana@corp.example') throw new Error('the page that opened the window did not show the sign-in');
    } },
  { id: 'new-tab-recorded', area: 'session recording',
    url: (e) => `${e.fx}/popups`,
    recordSession: async (s) => {
      await s.click('role=link[name="Open the article"]');
      await s.waitUrl(/popup-article/);
      await s.click('role=button[name="Like"]');
      await s.check('text', 'role=button[name="Article liked"]');
    },
    expect: { actions: ['goto', 'click', 'click', 'assertText'] } },
  // The last thing typed, with the field never left, is in the steps when the recording is finished. (Found when Finish was pressed right after typing.)
  { id: 'type-then-finish-without-blur', area: 'session recording',
    url: kitchen,
    recordSession: async (s) => {
      await s.click('label=Email');
      await s.type('last@typed.example');
      if (s.recorded.some((x) => x.action === 'fill')) throw new Error('the field was recorded before Finish: this case would prove nothing');
    },
    expect: { actions: ['goto', 'fill'] },
    evidence: (_g, _d, res) => { if (res.steps.find((x) => x.action === 'fill')?.value !== 'last@typed.example') throw new Error(`the last typed value is ${JSON.stringify(res.steps)}`); } },
  // Closing the session without a Finish still does not lose it.
  { id: 'type-then-session-close', area: 'session recording',
    url: kitchen,
    recordSession: async (s) => {
      await s.click('label=Email');
      await s.type('closing@typed.example');
      await s.stop();
    },
    expect: { actions: ['goto', 'fill'] },
    evidence: (_g, _d, res) => { if (res.steps.find((x) => x.action === 'fill')?.value !== 'closing@typed.example') throw new Error('closing the session lost the typed value'); } },
  // Two fields typed in without clicking anywhere (Tab between them): neither is lost.
  { id: 'type-tab-type-then-finish', area: 'session recording',
    url: kitchen,
    recordSession: async (s) => {
      await s.click('label=Email');
      await s.type('a@typed.example');
      await s.press('Tab');
      await s.type('s3cret');
    },
    agent: { env: { VANTAGEPROBE_SECRET_PASSWORD: 's3cret' } }, sessionEnv: { VANTAGEPROBE_SECRET_PASSWORD: 's3cret' },
    expect: { actions: ['goto', 'fill', 'fill'] },
    evidence: (_g, _d, res) => {
      const f = res.steps.filter((x) => x.action === 'fill');
      if (f[0]?.value !== 'a@typed.example' || f[1]?.value !== '{{secret.PASSWORD}}') throw new Error(`the two fields were recorded as ${JSON.stringify(f.map((x) => x.value))}`);
    } },
];
