// The same recorded test run in other engines: recorded in Chromium (the recorder's browser), deployed, and run by the agent in Firefox and in WebKit.
// The page reports the engine it runs in, so a run that quietly fell back to Chromium fails, and it loads a tracker from another host name that the check
// blocks: in these engines blocking is done in the browser by the runtime (Chromium does it in its own name lookup).
const engineCase = (engine, label) => ({
  id: `runs-in-${engine}`, area: 'browser engines', engine,
  url: (e) => `${e.fx}/engines`,
  record: async (r) => { await r.page.getByRole('button', { name: 'Show engine' }).click(); },
  finish: (s) => [...s, { action: 'assertText', targets: ['css=#engine'], value: 'Engine:' }],
  expect: { actions: ['goto', 'click', 'assertText'] },
  evidence: (_g, _d, _res, env) => {
    if (!env.hits.includes(`engine-${label}`)) throw new Error(`the run never reached the page in ${label}: ${env.hits.filter((h) => h.startsWith('engine-'))}`);
    if (!env.hits.includes('tracker-Chromium')) throw new Error('the tracker host was not reachable at all (recording in Chromium did not load it), so blocking proves nothing');
    if (env.hits.includes(`tracker-${label}`)) throw new Error(`the blocked host was reached from ${label}`);
  },
  agent: { config: { pw_browser: engine, pw_block: 'localhost' } },
});

export default [engineCase('firefox', 'Firefox'), engineCase('webkit', 'WebKit')];
