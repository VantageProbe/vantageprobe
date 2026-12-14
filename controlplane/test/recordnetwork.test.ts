import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recordingNetwork, recordingNetworkFrom } from '../src/recording';
import { makeApp, type TestCtx } from './helpers';

// The recorder takes the same network choices as a browser test, on the fly, and keeps the team's unless asked.
describe('recording network choices', () => {
  it('keeps the team’s settings unless the person ticked the box', () => {
    assert.equal(recordingNetworkFrom({ pw_proxy: 'http://p:3128' }), null);
  });
  it('takes proxy, PAC file, sign-ins and bypass list, and drops empty fields', () => {
    const n = recordingNetworkFrom({
      net_custom: 'on',
      pw_proxy: ' direct ',
      pw_proxy_pac: '',
      pw_proxy_auth: 'u:{{secret.PX}}',
      pw_proxy_bypass: '*.corp',
    });
    assert.deepEqual(n, {
      pw_proxy: 'direct',
      pw_proxy_auth: 'u:{{secret.PX}}',
      pw_proxy_bypass: '*.corp',
    });
  });
});

describe('how the recording browser looks to a page', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  it('passes language, time zone, colour scheme and user agent on, and drops what is not valid', async () => {
    const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    const n = await recordingNetwork(ctx.db, ctx.cfg, org, 'https://x.test', {
      pw_locale: 'en-GB',
      pw_timezone: 'Europe/London',
      pw_color_scheme: 'dark',
      pw_user_agent: 'TestAgent/1.0',
    });
    assert.equal(n.locale, 'en-GB');
    assert.equal(n.timezone, 'Europe/London');
    assert.equal(n.color_scheme, 'dark');
    assert.equal(n.user_agent, 'TestAgent/1.0');
    const bad = await recordingNetwork(ctx.db, ctx.cfg, org, 'https://x.test', {
      pw_locale: 'not a locale!!',
      pw_color_scheme: 'purple',
    });
    assert.equal(bad.locale, undefined);
    assert.equal(bad.color_scheme, undefined);
  });
});
