import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  AGENT_AUTH,
  VIEWER,
  addCheckVia,
  enc,
  form,
  leaseUntil,
  makeApp,
  type TestCtx,
} from './helpers';
import { scheduleTick } from '../src/scheduler';
import { assertHas, assertLacks, assertText, select } from './dom';
import {
  BROWSER_SETTINGS,
  cleanSettings,
  effectiveSettings,
  filmstripMode,
  jobConfig,
  settingsProblem,
} from '../src/browsersettings';

describe('browser settings as choices', () => {
  it('keeps a choice that is one of the options and a limit that is inside its range, and nothing else', () => {
    assert.deepEqual(
      cleanSettings({
        pw_video: 'always',
        pw_trace: 'bogus',
        pw_screenshots: 'all',
        pw_timeout_test: '90',
        pw_timeout_action: '0',
        pw_timeout_navigation: '99999',
        pw_timeout_expect: 'x',
        pw_locale: 'fr-FR',
        pw_timezone: 'Europe/Paris',
        pw_color_scheme: 'dark',
        pw_network: 'slow-4g',
        pw_evil: 'x',
        other: 1,
      }),
      {
        pw_video: 'always',
        pw_screenshots: 'all',
        pw_timeout_test: 90,
        pw_locale: 'fr-FR',
        pw_timezone: 'Europe/Paris',
        pw_color_scheme: 'dark',
        pw_network: 'slow-4g',
      },
    );
    assert.deepEqual(cleanSettings({ pw_network: 'dialup' }), {}, 'only the profiles that exist');
    // "not set" in every spelling a form or an API can use
    assert.deepEqual(
      cleanSettings({ pw_video: '', pw_trace: 'default', pw_locale: '  ', pw_timeout_test: null }),
      {},
    );
    for (const bad of ['<script>', 'en us', 'x'.repeat(80)])
      assert.deepEqual(cleanSettings({ pw_locale: bad }), {}, bad);
    for (const bad of ['../etc', 'Not A Zone', ''])
      assert.deepEqual(cleanSettings({ pw_timezone: bad }), {}, bad);
  });

  it('keeps a location, user agent, headers, sign-in and host lists that can be used, and says what is wrong with the rest', () => {
    const good = {
      pw_geolocation: ' 48.8566, 2.3522 ',
      pw_user_agent: 'Mozilla/5.0 VantageProbeMonitor',
      pw_headers: 'X-Monitor: vantageprobe\r\n\n  X-Api-Key: {{secret.EDGE_KEY}}  ',
      pw_http_credentials: 'monitor:{{secret.SITE_PASSWORD}}',
      pw_block: '*.doubleclick.net\nwww.googletagmanager.com',
      pw_hosts: 'shop.example.com 203.0.113.10\nv6.example.com 2001:db8::1',
    };
    assert.deepEqual(cleanSettings(good), {
      pw_geolocation: '48.8566, 2.3522',
      pw_user_agent: 'Mozilla/5.0 VantageProbeMonitor',
      pw_headers: 'X-Monitor: vantageprobe\nX-Api-Key: {{secret.EDGE_KEY}}',
      pw_http_credentials: 'monitor:{{secret.SITE_PASSWORD}}',
      pw_block: '*.doubleclick.net\nwww.googletagmanager.com',
      pw_hosts: 'shop.example.com 203.0.113.10\nv6.example.com 2001:db8::1',
    });
    assert.equal(settingsProblem(good), null);
    const cases: [Record<string, string>, RegExp][] = [
      [{ pw_geolocation: '91, 0' }, /latitude, longitude/],
      [{ pw_geolocation: 'Paris' }, /latitude, longitude/],
      [{ pw_user_agent: 'a\nb' }, /one line/],
      [{ pw_headers: 'not a header' }, /not a header/],
      [{ pw_headers: 'Host: evil.example' }, /set by the browser/],
      [{ pw_headers: 'Authorization: Bearer abc123' }, /keep it in a secret/],
      [{ pw_http_credentials: 'monitor:hunter2' }, /always kept in a secret/],
      [{ pw_proxy_auth: 'corp:hunter2' }, /Proxy sign-in is username:\{\{secret\.NAME\}\}/],
      [{ pw_block: 'ads.example/path' }, /not a host name/],
      [{ pw_hosts: 'shop.example.com' }, /a host and an IP address/],
      [{ pw_hosts: 'shop.example.com not-an-ip' }, /a host and an IP address/],
    ];
    for (const [input, msg] of cases) {
      assert.match(settingsProblem(input) ?? '', msg, JSON.stringify(input));
      assert.deepEqual(cleanSettings(input), {}, `${JSON.stringify(input)} is not kept`);
    }
  });

  it('keeps a proxy sign-in that names a secret, with a PAC file or the agent’s own proxy', () => {
    const v = {
      pw_proxy_pac: 'http://wpad.corp/proxy.pac',
      pw_proxy_auth: 'corp:{{secret.PROXY_PW}}',
    };
    assert.equal(settingsProblem(v), null);
    assert.deepEqual(cleanSettings(v), v);
    assert.match(
      settingsProblem({
        pw_proxy: 'http://corp:{{secret.P}}@proxy.corp:3128',
        pw_proxy_auth: v.pw_proxy_auth,
      }) ?? '',
      /already has a user name and password/,
    );
    assert.match(
      settingsProblem({ ...v, pw_browser: 'firefox' }) ?? '',
      /PAC file works in Chromium only/,
    );
    assert.deepEqual(cleanSettings({ pw_proxy_auth: 'corp:{{secret.PROXY_PW}}' }), {
      pw_proxy_auth: 'corp:{{secret.PROXY_PW}}',
    });
  });

  it('runs in Firefox or WebKit when chosen, and refuses what only Chromium can do there', () => {
    assert.deepEqual(cleanSettings({ pw_browser: 'firefox' }), { pw_browser: 'firefox' });
    assert.deepEqual(cleanSettings({ pw_browser: 'netscape' }), {}, 'only the three engines');
    assert.equal(
      settingsProblem({ pw_browser: 'webkit', pw_block: '*.ads.example' }),
      null,
      'blocking works in every engine',
    );
    assert.match(
      settingsProblem({ pw_browser: 'firefox', pw_hosts: 'a.example 192.0.2.1' }) ?? '',
      /Host addresses are a Chromium feature: Firefox/,
    );
    assert.match(
      settingsProblem({ pw_browser: 'webkit', pw_network: 'slow-3g' }) ?? '',
      /Network speed is a Chromium feature, and WebKit/,
    );
    assert.equal(
      settingsProblem({
        pw_browser: 'chromium',
        pw_hosts: 'a.example 192.0.2.1',
        pw_network: 'slow-3g',
      }),
      null,
    );
  });

  it('takes a client certificate and its key from secrets only, and both together', () => {
    const both = {
      pw_client_cert: '{{secret.CLIENT_CERT}}',
      pw_client_key: '{{secret.CLIENT_KEY}}',
    };
    assert.deepEqual(cleanSettings(both), both);
    assert.equal(settingsProblem(both), null);
    assert.match(
      settingsProblem({
        pw_client_cert: '-----BEGIN CERTIFICATE-----',
        pw_client_key: '{{secret.K}}',
      }) ?? '',
      /comes from a secret/,
    );
    assert.match(
      settingsProblem({ pw_client_cert: '{{secret.CLIENT_CERT}}' }) ?? '',
      /both the certificate and its private key/,
    );
  });

  it('says where each value comes from: the check, the team, or the built-in one', () => {
    const e = effectiveSettings(
      { pw_video: 'off', pw_timeout_test: 30 },
      { pw_video: 'always', pw_trace: 'always' },
    );
    assert.deepEqual(e.pw_video, { value: 'off', source: 'check' });
    assert.deepEqual(e.pw_trace, { value: 'always', source: 'team' });
    assert.deepEqual(e.pw_timeout_test, { value: 30, source: 'check' });
    assert.deepEqual(e.pw_timeout_action, { value: 30, source: 'built-in' });
    assert.equal(Object.keys(e).length, BROWSER_SETTINGS.length);
  });

  it('fills a job: the path and the proxy are on for what has them, a browser test gets the team’s defaults, and a check’s own words stay', () => {
    const team = { pw_video: 'always', pw_timeout_test: 200, pw_locale: 'de-DE' } as const;
    const b = jobConfig('browser', { spec: 'a.spec.ts', pw_video: 'off' }, team);
    assert.equal(b.network_path, true);
    assert.equal(b.proxy_metrics, true);
    assert.equal(b.proxy_path, true);
    assert.equal(b.pw_video, 'off', 'the check’s own choice beats the team’s');
    assert.equal(b.pw_timeout_test, 200);
    assert.equal(b.pw_locale, 'de-DE');
    assert.equal(b.spec, 'a.spec.ts');
    assert.equal(
      jobConfig('http', { network_path: false }, team).network_path,
      false,
      'turned off stays off',
    );
    assert.equal(jobConfig('http', { proxy_metrics: false }, null).proxy_metrics, false);
    const http = jobConfig('http', {}, team);
    assert.equal(http.pw_video, undefined, 'browser settings are for browser tests');
    assert.equal(jobConfig('tcp', {}, null).network_path, true);
    for (const t of ['ping', 'dns', 'ssh', 'smtp', 'postgres', 'grpc'])
      assert.equal(
        jobConfig(t, {}, null).network_path,
        true,
        `${t} talks to one host: its path is measured`,
      );
    assert.equal(jobConfig('tcp', {}, null).proxy_metrics, undefined, 'a proxy is for web checks');
    for (const t of ['bgp', 'heartbeat', 'domain'])
      assert.equal(
        jobConfig(t, {}, null).network_path,
        undefined,
        `${t} has no route worth tracing by default`,
      );
  });

  it('takes a proxy, a PAC file and sites that skip the proxy, and gives the proxy to the agent', () => {
    const ok = { pw_proxy: 'http://mon:{{secret.PROXY_PASSWORD}}@proxy.corp:3128' };
    assert.equal(settingsProblem(ok), null);
    assert.equal(settingsProblem({ pw_proxy: '@corp' }), null);
    assert.equal(settingsProblem({ pw_proxy: 'direct' }), null);
    assert.match(
      settingsProblem({ pw_proxy: 'http://mon:hunter2@proxy.corp:3128' })!,
      /password in a secret/,
    );
    assert.match(settingsProblem({ pw_proxy: 'ftp://proxy' })!, /http:\/\/, https:\/\/ or socks5/);
    assert.match(settingsProblem({ pw_proxy_pac: 'wpad.dat' })!, /not the address of a PAC file/);
    assert.equal(settingsProblem({ pw_proxy_pac: 'file:///etc/vantageprobe/proxy.pac' }), null);
    assert.match(
      settingsProblem({ pw_proxy: 'direct', pw_proxy_pac: 'http://w/p.pac' })!,
      /not both/,
    );
    assert.match(
      settingsProblem({ pw_browser: 'webkit', pw_proxy_pac: 'http://w/p.pac' })!,
      /WebKit cannot use one/,
    );
    assert.match(settingsProblem({ pw_proxy_bypass: 'ok.example\nbad host!' })!, /not a host/);
    assert.equal(
      jobConfig('browser', {}, { pw_proxy: '@corp' }).proxy,
      '@corp',
      'the team’s proxy reaches the agent',
    );
    assert.equal(
      jobConfig('browser', { proxy: 'direct' }, { pw_proxy: '@corp' }).proxy,
      'direct',
      'the check’s own beats it',
    );
  });

  it('takes a picture after every step only when the filmstrip is chosen', () => {
    assert.equal(
      filmstripMode({}, null),
      'off',
      'off unless chosen: those are not screenshots the test asked for',
    );
    assert.equal(filmstripMode({}, { pw_filmstrip: 'manual' }), 'manual');
    assert.equal(filmstripMode({ pw_filmstrip: 'off' }, { pw_filmstrip: 'always' }), 'off');
    assert.equal(
      filmstripMode({ filmstrip: true }, { pw_filmstrip: 'off' }),
      'always',
      'the older per-check option still holds',
    );
    assert.equal(jobConfig('browser', { filmstrip: true }, null).pw_filmstrip, 'always');
    assert.equal(
      cleanSettings({ pw_filmstrip: 'sometimes' }).pw_filmstrip,
      undefined,
      'only the choices offered',
    );
  });
});

describe('browser defaults in the product', () => {
  let ctx: TestCtx;
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const post = (
    url: string,
    body: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...headers, ...form }, payload: enc(body) });
  const leased: {
    job_id: number;
    check: { slug: string; type?: string; config: Record<string, unknown> };
  }[] = [];
  const lease = async (slug: string) => {
    if (!leased.some((j) => j.check.slug === slug)) await leaseUntil(ctx, leased as never, slug);
    const j = leased.find((x) => x.check.slug === slug);
    if (!j) throw new Error('no job for ' + slug);
    return j.check.config;
  };
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(`UPDATE agents SET browser = true`);
  });
  after(async () => {
    await ctx.close();
  });

  it('shows the team’s defaults, and only an admin can change them', async () => {
    const page = (await get('/tests/defaults')).body;
    assertText(page, 'Browser defaults');
    assert.equal(select(page, '.pwr').length, BROWSER_SETTINGS.length, 'one row per setting');
    assertHas(page, 'button', 'Save defaults');
    assert.equal((await post('/tests/defaults', { pw_video: 'always' }, VIEWER)).statusCode, 403);
    const saved = await post('/tests/defaults', {
      pw_video: 'always',
      pw_timeout_test: '200',
      pw_trace: 'bogus',
      pw_locale: 'de-DE',
    });
    assert.equal(saved.statusCode, 302);
    const after = (await get('/tests/defaults?ok=Saved')).body;
    assertHas(after, 'input[name="pw_video"][value="always"][checked]');
    assertHas(after, '.pwr.is-set input[name="pw_video"]');
    assertHas(after, 'input[name="pw_timeout_test"][value="200"]');
    assertHas(after, 'input[name="pw_locale"][value="de-DE"]');
    assertLacks(
      after,
      '.pwr.is-set [name="pw_trace"]',
      undefined,
      'a value that is not a choice is not kept',
    );
    // the Tests page leads there
    assertHas((await get('/tests')).body, 'a[href="/tests/defaults"]', 'Browser defaults');
  });

  it('puts the team’s defaults, and the path, in the job of a browser check, and a check’s own choice beats them', async () => {
    await addCheckVia(ctx, {
      name: 'Plain',
      slug: 'plain',
      type: 'browser',
      target: 'https://a.example.com',
      interval_seconds: '60',
      cfg_spec: 'a.spec.ts',
    });
    await addCheckVia(ctx, {
      name: 'Own',
      slug: 'own',
      type: 'browser',
      target: 'https://b.example.com',
      interval_seconds: '60',
      cfg_spec: 'b.spec.ts',
      cfg_pw_video: 'off',
      cfg_pw_timeout_test: '45',
    });
    const plain = await lease('plain');
    assert.equal(plain.pw_video, 'always');
    assert.equal(plain.pw_timeout_test, 200);
    assert.equal(plain.pw_locale, 'de-DE');
    assert.equal(plain.network_path, true);
    assert.equal(plain.proxy_metrics, true);
    const own = await lease('own');
    assert.equal(own.pw_video, 'off');
    assert.equal(own.pw_timeout_test, 45);
    assert.equal(own.pw_locale, 'de-DE', 'what the check does not choose is the team’s');
  });

  it('keeps the network path on unless the check turns it off', async () => {
    await addCheckVia(ctx, {
      name: 'Web',
      slug: 'web',
      type: 'http',
      target: 'https://c.example.com',
      interval_seconds: '60',
      cfg_network_path_set: '1',
      cfg_network_path: 'on',
    });
    await addCheckVia(ctx, {
      name: 'Quiet',
      slug: 'quiet',
      type: 'http',
      target: 'https://d.example.com',
      interval_seconds: '60',
      cfg_network_path_set: '1',
    });
    const web = await lease('web');
    const quiet = await lease('quiet');
    assert.equal(web.network_path, true);
    assert.equal(quiet.network_path, false, 'an unticked box on the form is "off"');
    // the form offers it ticked for a new check, and unticked for one that turned it off
    assertHas((await get('/checks/new')).body, 'input[name="cfg_network_path"][checked]');
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'quiet'`)).rows[0].id;
    assertLacks((await get(`/checks/${id}/edit`)).body, 'input[name="cfg_network_path"][checked]');
  });

  it('has no proxy checkboxes to tick, and says the proxy is found by itself', async () => {
    const page = (await get('/checks/new')).body;
    assertLacks(page, 'input[name="cfg_proxy_metrics"]');
    assertLacks(page, 'input[name="cfg_proxy_path"]');
    assertText(page, 'found and measured automatically');
    // and the browser settings are in the form, each starting at the team's value
    assertHas(page, '#pwsettings');
    assertHas(page, '.pwseg-o.inh input[name="cfg_pw_video"][value=""][checked]');
    assertHas(page, '.pwr .chip.inh', /Team: On every run/);
  });

  it('saves a browser check’s own choices, cleaned, and shows how many it changed', async () => {
    const r = await post('/checks', {
      name: 'Choice',
      slug: 'choice',
      type: 'browser',
      target: 'https://e.example.com',
      cfg_spec: 'e.spec.ts',
      interval_seconds: '300',
      timeout_seconds: '200',
      enabled: 'on',
      all_agents: 'on',
      cfg_pw_video: 'always',
      cfg_pw_trace: 'nonsense',
      cfg_pw_timeout_action: '12',
      cfg_pw_color_scheme: '',
    });
    assert.equal(r.statusCode, 302);
    const cfg = (await ctx.db.query(`SELECT config FROM checks WHERE slug = 'choice'`)).rows[0]
      .config;
    assert.equal(cfg.pw_video, 'always');
    assert.equal(cfg.pw_timeout_action, 12);
    assert.equal(cfg.pw_trace, undefined);
    assert.equal(cfg.pw_color_scheme, undefined);
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'choice'`)).rows[0].id;
    assertText((await get(`/checks/${id}/edit`)).body, '2 changed for this check');
  });

  it('shows the real source of each limit on the check', async () => {
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'choice'`)).rows[0].id;
    const page = (await get(`/checks/${id}`)).body;
    assertText(page, 'this check’s browser settings');
    assertText(page, 'the team’s browser defaults');
  });
  it('says why a default cannot be saved, and keeps the lists as text areas', async () => {
    const page = (await get('/tests/defaults')).body;
    for (const k of ['pw_headers', 'pw_block', 'pw_hosts'])
      assertHas(page, `textarea[name="${k}"]`);
    const bad = await post('/tests/defaults', { pw_headers: 'Authorization: Bearer abc123' });
    assert.equal(bad.statusCode, 302);
    assert.match(String(bad.headers.location), /err=.*secret/);
    assert.equal(
      (await post('/tests/defaults', { pw_block: '*.doubleclick.net\nads.example' })).statusCode,
      302,
    );
    assertHas(
      (await get('/tests/defaults')).body,
      'textarea[name="pw_block"]',
      '*.doubleclick.net',
    );
  });

  it('refuses a browser check whose own settings cannot be used, and says why', async () => {
    const r = await post('/checks', {
      name: 'Bad header',
      slug: 'bad-header',
      type: 'browser',
      target: 'https://e.example.com',
      cfg_spec: 'e.spec.ts',
      interval_seconds: '300',
      timeout_seconds: '200',
      enabled: 'on',
      all_agents: 'on',
      cfg_pw_http_credentials: 'monitor:hunter2',
    });
    assertText(r.body, 'always kept in a secret');
    assert.equal(
      (await ctx.db.query(`SELECT 1 FROM checks WHERE slug = 'bad-header'`)).rowCount,
      0,
    );
  });
});
