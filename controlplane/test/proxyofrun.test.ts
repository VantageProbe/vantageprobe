import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, runCheck, runPage, type TestCtx } from './helpers';
import { redirectSpec } from '../src/pathspec';

// The network section, the timings and the exchange of one run must tell the same story about the proxy.
describe('a run whose redirect led through the proxy', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Portal', slug: 'portal', target: 'https://portal.corp/' });
  });
  after(async () => {
    await ctx.close();
  });

  it('says for each request whether it was direct or went through the proxy', () => {
    const spec = redirectSpec(
      [{ from: 'https://portal.corp/', to: 'https://login.example.com/', status: 302, ms: 40 }],
      'https://login.example.com/',
      200,
      'gw.corp:3128',
    );
    assert.deepEqual(
      spec.nodes[0].detail.find((d) => d[0] === 'Reached'),
      ['Reached', 'directly'],
    );
    assert.deepEqual(
      spec.nodes[1].detail.find((d) => d[0] === 'Reached'),
      ['Reached', 'through the proxy gw.corp:3128'],
    );
  });

  it('shows the proxy and which requests used it in the network section of the same run', async () => {
    const uid = await runCheck(ctx, 'portal', {
      data: {
        url: 'https://portal.corp/',
        status_code: 200,
        proxy_addr: 'gw.corp:3128',
        redirects: {
          count: 1,
          hops: [
            { from: 'https://portal.corp/', to: 'https://login.example.com/', status: 302, ms: 40 },
          ],
        },
        proxy: {
          used: true,
          address: 'gw.corp:3128',
          sent: 3,
          received: 3,
          note: "Only some of this run's requests used the proxy: login.example.com through it, portal.corp directly.",
        },
      },
    });
    const page = (await runPage(ctx.app, uid)).body;
    assert.match(page, /gw\.corp:3128/);
    assert.match(page, /Only some of this run(&#39;|')s requests used the proxy/);
    assert.doesNotMatch(page, /No proxy was in effect/);
  });
});
