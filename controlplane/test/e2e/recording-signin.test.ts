/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import http from 'node:http';
import type net from 'node:net';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, enc, form, makeApp, type TestCtx } from '../helpers';
import { playAgent, runtimeFolder, type Relay } from './relay';

// Recording through what stands between a browser and a site: a site behind the browser's own sign-in box, a proxy the PAC file picks that wants
// a password, and a single sign-on through an identity provider. Real Chromium on both sides; the site, the proxy and the provider are small
// servers here, and the relay is the same one the other recording tests use.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const at = (x: number, y: number) =>
  `position:absolute;left:${x}px;top:${y}px;width:240px;height:40px;font-size:18px`;
// the provider's pages: a sign-in form, then a question it asks only sometimes
const LOGIN = `<!doctype html><title>Sign in to demo</title><body style="margin:0;font-family:system-ui">
<form action="/realms/demo/login-actions/authenticate" method="get">
<input name="username" aria-label="Username" style="${at(100, 100)}"><input name="password" type="password" aria-label="Password" style="${at(100, 180)}">
<button style="${at(100, 260)}">Sign in</button></form></body>`;
const KMSI = `<!doctype html><title>Stay signed in?</title><body style="margin:0;font-family:system-ui"><h1 style="position:absolute;left:100px;top:20px;margin:0">Stay signed in?</h1>
<button onclick="location='/app/home'" style="${at(100, 100)}">Yes</button><button onclick="location='/app/home'" style="${at(100, 180)}">No</button></body>`;

describe('recording through sign-ins and proxies, in a real browser', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let site: http.Server;
  let proxy: http.Server;
  let siteUrl = '';
  let pacUrl = '';
  const seen: string[] = [];
  const relays: Relay[] = [];

  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    site = http.createServer((q, r) => {
      const u = q.url ?? '/';
      seen.push(`${u} ${q.headers.authorization ?? ''}`);
      r.setHeader('content-type', 'text/html');
      if (u.startsWith('/proxy.pac')) {
        r.setHeader('content-type', 'application/x-ns-proxy-autoconfig');
        return r.end(
          `function FindProxyForURL(u, h) { return h === 'intranet.test' ? 'PROXY 127.0.0.1:${(proxy.address() as AddressInfo).port}' : 'DIRECT'; }`,
        );
      }
      if (u.startsWith('/basic')) {
        if (
          q.headers.authorization !== `Basic ${Buffer.from('monitor:pw-123').toString('base64')}`
        ) {
          r.writeHead(401, { 'www-authenticate': 'Basic realm="intranet"' });
          return r.end('<title>Sign in needed</title>no');
        }
        return r.end('<title>Inside</title><h1>Inside</h1>');
      }
      if (u.startsWith('/app/home')) return r.end('<title>Home</title><h1>Welcome back</h1>');
      if (u.startsWith('/app')) {
        r.writeHead(302, {
          location: '/realms/demo/protocol/openid-connect/auth?client_id=app&response_type=code',
        });
        return r.end();
      }
      if (u.startsWith('/realms/demo/protocol/openid-connect/auth')) return r.end(LOGIN);
      if (u.startsWith('/realms/demo/login-actions/authenticate')) return r.end(KMSI);
      r.end('<title>Hello</title><h1>Hello from the intranet</h1>');
    });
    await new Promise<void>((ok) => site.listen(0, '127.0.0.1', ok));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    pacUrl = `${siteUrl}/proxy.pac`;
    // a proxy that wants a password, and sends every name to the site
    proxy = http.createServer((q, r) => {
      const auth = q.headers['proxy-authorization'];
      seen.push(`proxy ${q.url} ${auth ?? 'none'}`);
      if (auth !== `Basic ${Buffer.from('corp:pp-456').toString('base64')}`) {
        r.writeHead(407, { 'proxy-authenticate': 'Basic realm="corp"' });
        return r.end();
      }
      const u = new URL(q.url ?? '/');
      const up = http.request(
        {
          host: '127.0.0.1',
          port: (site.address() as AddressInfo).port,
          path: u.pathname + u.search,
          method: q.method,
          headers: q.headers,
        },
        (x) => {
          r.writeHead(x.statusCode ?? 502, x.headers);
          x.pipe(r);
        },
      );
      q.pipe(up);
    });
    proxy.on('connect', (_q, sock: net.Socket) => sock.end('HTTP/1.1 405 Not here\r\n\r\n'));
    await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
    for (const [name, value] of [
      ['SITE_PW', 'pw-123'],
      ['PROXY_PW', 'pp-456'],
    ])
      await ctx.app.inject({
        method: 'POST',
        url: '/settings/secrets',
        headers: { ...ADMIN, ...form },
        payload: enc({ name, value }),
      });
    browser = await chromium.launch();
  });
  after(async () => {
    for (const r of relays) r.stop();
    await browser?.close();
    site?.close();
    proxy?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  /** Opens the recording page on `url`, with the network settings given (for this recording only), and waits for the browser to answer. */
  async function record(url: string, netSettings: Record<string, string> = {}) {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1500, height: 1000 },
    });
    const page = await context.newPage();
    const agent = playAgent(base, runtimeFolder());
    relays.push(agent);
    await page.goto(`${base}/tests/record`);
    await page.fill('#rurl', url);
    if (Object.keys(netSettings).length) {
      await page.evaluate(
        () => ((document.querySelector('details.recnet') as HTMLDetailsElement).open = true),
      );
      await page.check('input[name=net_custom]');
      for (const [k, v] of Object.entries(netSettings)) await page.fill(`[name=${k}]`, v);
    }
    await page.click('text=Start recording');
    await page.waitForSelector('#rec');
    await page.waitForFunction(
      () =>
        (document.getElementById('rnote') as HTMLElement).hidden ||
        /bad/.test(document.getElementById('rnote')!.className),
      null,
      { timeout: 60000 },
    );
    // measured at each click: a notice above the picture moves it down
    const click = async (x: number, y: number) => {
      const cb = await page.locator('#rcanvas').boundingBox();
      const scale = cb.width / 1280;
      await page.mouse.click(cb.x + x * scale, cb.y + y * scale);
    };
    return {
      page,
      agent,
      click,
      done: () => {
        agent.stop();
        return context.close();
      },
    };
  }
  const hint = (page: any) =>
    page
      .waitForFunction(() => !(document.getElementById('rhint') as HTMLElement).hidden, null, {
        timeout: 15000,
      })
      .then(async () => (await page.locator('#rhinttext').textContent()) ?? '');

  it('a site behind the browser’s own sign-in box: says what to add, and with HTTP sign-in it opens', async () => {
    const a = await record(`${siteUrl}/basic/`);
    assert.match(
      await hint(a.page),
      /127\.0\.0\.1:\d+ asks for a sign-in in the browser’s own box \(Basic\)\. Add it in the browser settings under HTTP sign-in/,
    );
    assert.match(await a.page.locator('#rhint').getAttribute('class'), /warn/);
    await a.done();

    const b = await record(`${siteUrl}/basic/`, {
      pw_http_credentials: 'monitor:{{secret.SITE_PW}}',
    });
    await b.page.waitForFunction(
      () => (document.getElementById('raddr') as HTMLInputElement).value.includes('/basic/'),
      null,
      {
        timeout: 15000,
      },
    );
    assert.ok(
      seen.some((s) => s.startsWith('/basic/ Basic ')),
      'the browser signed in',
    );
    assert.equal(
      await b.page.locator('#rhint').isHidden(),
      true,
      'nothing to say when the sign-in works',
    );
    await b.done();
  });

  it('a proxy the PAC file picks that wants a password: fails at once and says so, and with Proxy sign-in it goes through', async () => {
    const started = Date.now();
    const a = await record('http://intranet.test/hello', { pw_proxy_pac: pacUrl });
    await a.page.waitForFunction(
      () => /bad/.test(document.getElementById('rnote')!.className),
      null,
      { timeout: 25000 },
    );
    const said = (await a.page.locator('#rnote').textContent()) ?? '';
    assert.match(
      said,
      /The proxy asks for a user name and password \(Basic\)\. Add them in the browser settings under Proxy sign-in/,
    );
    assert.ok(Date.now() - started < 25000, 'without waiting for the page load to time out');
    await a.done();

    const b = await record('http://intranet.test/hello', {
      pw_proxy_pac: pacUrl,
      pw_proxy_auth: 'corp:{{secret.PROXY_PW}}',
    });
    assert.equal(
      await b.page.locator('#rnote').isHidden(),
      true,
      (await b.page.locator('#rnote').textContent()) ?? '',
    );
    assert.ok(
      seen.some((s) => s.startsWith('proxy http://intranet.test/hello Basic ')),
      `the PAC file's proxy was given the sign-in: ${seen.filter((s) => s.startsWith('proxy')).join(' | ')}`,
    );
    await b.done();
  });

  it('a picture that loads after the recording failed leaves the reason on the page', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
    const page = await context.newPage();
    // the browser's last picture and its failure reach the page in one answer, and the picture takes longer to load
    const jpeg = await page.screenshot({ type: 'jpeg' });
    await page.route('**/tests/record/*/state*', (r: any) =>
      r.fulfill({ json: { status: 'failed', error: 'The proxy said no.', seq: 1, steps: [] } }),
    );
    await page.route('**/tests/record/*/frame.jpg*', async (r: any) => {
      await page.waitForFunction(() => /bad/.test(document.getElementById('rnote')!.className));
      await r.fulfill({ contentType: 'image/jpeg', body: jpeg });
    });
    await page.goto(`${base}/tests/record`);
    await page.fill('#rurl', `${siteUrl}/hello`);
    await page.click('text=Start recording');
    // the picture is on the page once the canvas has its size
    await page.waitForFunction(
      () =>
        (document.getElementById('rcanvas') as HTMLCanvasElement)?.width === 1280 &&
        document.activeElement?.id === 'rcanvas',
      null,
      { timeout: 15000 },
    );
    assert.equal(await page.locator('#rnote').isVisible(), true, 'the reason stays');
    assert.equal(await page.locator('#rnote').textContent(), 'The proxy said no.');
    await context.close();
    // no agent took this recording: the next test's agent must not be handed it
    await ctx.db.query(`UPDATE record_sessions SET status = 'ended' WHERE status = 'pending'`);
  });

  it('single sign-on: says it is signing in through the provider, keeps the sign-in steps, and makes a question asked only sometimes optional', async () => {
    const r = await record(`${siteUrl}/app/`);
    assert.match(
      await hint(r.page),
      /^Signing in through Keycloak\. Its pages are recorded like any other/,
    );
    assert.doesNotMatch(await r.page.locator('#rhint').getAttribute('class'), /warn/);
    await r.click(220, 120);
    await r.page.keyboard.type('ana');
    await r.click(220, 200);
    await r.page.keyboard.type('s3cret-typed');
    await r.click(220, 280);
    await r.page.waitForFunction(
      () => (document.getElementById('raddr') as HTMLInputElement).value.includes('login-actions'),
      null,
      {
        timeout: 15000,
      },
    );
    await new Promise((ok) => setTimeout(ok, 500));
    await r.click(220, 200); // No
    await r.page.waitForFunction(
      () => (document.getElementById('raddr') as HTMLInputElement).value.includes('/app/home'),
      null,
      {
        timeout: 15000,
      },
    );
    await r.page
      .waitForFunction(
        () => /if asked/.test(document.getElementById('rsteps')!.textContent ?? ''),
        null,
        {
          timeout: 15000,
        },
      )
      .catch(async () =>
        assert.fail(`no step marked “if asked”: ${await r.page.locator('#rsteps').textContent()}`),
      );
    const text = (await r.page.locator('#rsteps li').allInnerTexts()).join('\n');
    assert.match(text, /Type into Username\s+ana/);
    assert.match(text, /\{\{secret\.PASSWORD\}\}/);
    assert.doesNotMatch(text, /s3cret-typed/);
    const steps = (
      await ctx.db.query('SELECT steps FROM record_sessions ORDER BY created_at DESC LIMIT 1')
    ).rows[0].steps as any[];
    const signIn = steps.find((s) => /Sign in/.test(s.name));
    const no = steps.find((s) => /No/.test(s.name) && /if asked/.test(s.name));
    assert.ok(
      signIn && !signIn.optional,
      `the sign-in itself is never optional: ${JSON.stringify(steps.map((s) => s.name))}`,
    );
    assert.ok(
      no?.optional,
      `the answer to “Stay signed in?” is optional: ${JSON.stringify(steps)}`,
    );
    assert.ok(
      !steps.some((s) => /Username|PASSWORD/.test(JSON.stringify(s)) && s.optional),
      'typing on the sign-in page is not optional',
    );
    await r.done();
  });
});
