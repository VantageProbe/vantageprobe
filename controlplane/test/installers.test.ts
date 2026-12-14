import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { baseUrlFor } from '../src/config';

describe('enrolling a device', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp({ publicUrl: 'http://localhost:8080' });
  });
  after(async () => {
    await ctx.close();
  });

  it('serves the installer scripts without a sign-in, as plain text', async () => {
    const ps = await ctx.app.inject({ method: 'GET', url: '/install/endpoint.ps1' });
    assert.equal(ps.statusCode, 200);
    assert.match(ps.headers['content-type'] as string, /text\/plain/);
    assert.match(ps.body, /-ControlUrl/);
    assert.match(ps.body, /-AllowHttp/);
    const sh = await ctx.app.inject({ method: 'GET', url: '/install/endpoint.sh' });
    assert.equal(sh.statusCode, 200);
    assert.match(sh.body, /^#!\/bin\/sh/);
    assert.match(sh.body, /ALLOW_HTTP/);
    assert.doesNotMatch(
      ps.body + sh.body,
      /enr_[A-Za-z0-9_-]{20,}/,
      'no token is ever baked into a script',
    );
  });

  it('offers a download button beside the commands, for the agent and the browser extension', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/endpoints/enroll', headers: ADMIN });
    const base = ctx.cfg.releaseBase;
    for (const f of [
      'vantageprobe-agent_windows_amd64.zip',
      'vantageprobe-agent_macos_universal.pkg',
      'vantageprobe-agent_linux_amd64.tar.gz',
      'vantageprobe-agent_linux_arm64.tar.gz',
      'vantageprobe-app-experience.zip',
    ])
      assert.ok(r.body.includes(`href="${base}/${f}" download`), `a button for ${f}`);
    const t = await ctx.app.inject({
      method: 'POST',
      url: '/agents',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'dl-agent' }),
    });
    assert.match(t.body, /docker run/, 'the command is still shown');
    assert.ok(t.body.includes(`href="${base}/vantageprobe-agent_linux_amd64.tar.gz" download`));
    const b = await ctx.app.inject({ method: 'GET', url: '/tests/builder?name=x', headers: ADMIN });
    assert.ok(b.body.includes(`href="${base}/vantageprobe-recorder.zip" download`));
  });

  it('marks every token, link and command to be copied with one click', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/endpoints/enroll',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Copy' }),
    });
    const blocks = r.body.match(/<pre[^>]*data-copy/g) ?? [];
    assert.ok(blocks.length >= 4, 'the token and the three commands each get a copy button');
    const shell = await ctx.app.inject({ method: 'GET', url: '/assets/shell.js' });
    assert.match(shell.body, /pre\[data-copy\]/, 'the page script adds the buttons');
    assert.match(shell.body, /execCommand\('copy'\)/, 'and still copies on a plain http address');
  });

  it('shows one command per system that agrees with the address the page was opened on', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/endpoints/enroll',
      headers: { ...ADMIN, ...form, host: '10.1.2.3:8080' },
      payload: enc({ name: 'Rollout' }),
    });
    const tok = /enr_[A-Za-z0-9_-]+/.exec(r.body)![0];
    assert.match(
      r.body,
      /http:\/\/10\.1\.2\.3:8080\/install\/endpoint\.ps1/,
      'the localhost PUBLIC_URL is not handed to other machines',
    );
    assert.match(
      r.body,
      new RegExp(
        `-ControlUrl &#39;http://10\\.1\\.2\\.3:8080&#39; -EnrollToken &#39;${tok}&#39; -AllowHttp`,
      ),
    );
    assert.match(r.body, /ALLOW_HTTP=1 sh/);
    assert.match(
      r.body,
      /vantageprobe-agent endpoint --control-url http:\/\/10\.1\.2\.3:8080 --enroll-token enr_/,
    );
    assert.doesNotMatch(r.body, /AGENT_MODE=endpoint/);
    assert.match(r.body, /PUBLIC_URL is http:\/\/localhost:8080, which other machines cannot use/);
  });

  it('chooses the address: a real PUBLIC_URL wins, localhost gives way to the name used', () => {
    const req = (host: string, protocol = 'http') => ({ protocol, headers: { host } });
    assert.equal(
      baseUrlFor({ publicUrl: 'https://vantageprobe.example.com' }, req('10.0.0.5:8080')),
      'https://vantageprobe.example.com',
    );
    assert.equal(
      baseUrlFor({ publicUrl: 'http://localhost:8080' }, req('10.0.0.5:8080')),
      'http://10.0.0.5:8080',
    );
    assert.equal(
      baseUrlFor({ publicUrl: 'http://localhost:8080' }, req('localhost:8080')),
      'http://localhost:8080',
    );
    assert.equal(
      baseUrlFor({ publicUrl: '' }, req('vantageprobe.lan', 'https')),
      'https://vantageprobe.lan',
    );
  });
});
