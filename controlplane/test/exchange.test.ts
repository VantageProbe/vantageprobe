import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { exchangeCard } from '../src/pages.exchange';
import { statusMeaning } from '../src/statusmeaning';

describe('what an HTTP answer points at', () => {
  it('says a 404 is not a network problem', () => {
    assert.match(statusMeaning({ status_code: 404 }) ?? '', /nothing exists at this address/);
  });
  it('names the proxy or gateway that answered a 502/504 and notes a slow answer', () => {
    const m =
      statusMeaning({
        status_code: 504,
        ttfb_ms: 30000,
        response: { headers: { Via: '1.1 corp-proxy' } },
      }) ?? '';
    assert.match(m, /corp-proxy/);
    assert.match(m, /30\.0 s|30 s|30000/);
  });
  it('has nothing to add for a success', () => {
    assert.equal(statusMeaning({ status_code: 200 }), null);
  });
});

describe('the request and response card', () => {
  it('shows headers, protocol, address and TLS of a 404', () => {
    const out = String(
      exchangeCard({
        status_code: 404,
        status_text: '404 Not Found',
        proto: 'HTTP/2.0',
        remote_addr: '10.0.0.1:443',
        tls: {
          version: 'TLS 1.3',
          alpn: 'h2',
          cipher: 'TLS_AES_128_GCM_SHA256',
          subject: 'x.test',
          issuer: 'Some CA',
        },
        request: { headers: { Host: 'x.test' } },
        response: { headers: { Server: 'nginx' }, body_bytes: 12, body: 'not found' },
      }),
    );
    for (const s of ['404 Not Found', 'HTTP/2.0', '10.0.0.1:443', 'TLS 1.3', 'nginx', 'not found'])
      assert.ok(out.includes(s), s);
  });
  it('rates the time to the first byte as a browser check rates the same figure', () => {
    const card = (ms: number) =>
      String(
        exchangeCard({
          status_code: 200,
          ttfb_ms: ms,
          request: { headers: {} },
          response: { headers: {} },
        }),
      );
    assert.match(card(240), /chip ok">240 ms<\/span> <span class="mut">good/);
    assert.match(card(800), /chip ok">800 ms/, '800 ms is still good');
    assert.match(card(1200), /chip warn">1\.20 s<\/span> <span class="mut">needs improvement/);
    assert.match(card(2600), /chip bad">2\.60 s<\/span> <span class="mut">poor/);
    assert.ok(
      !/Time to first byte/.test(
        String(
          exchangeCard({ status_code: 200, request: { headers: {} }, response: { headers: {} } }),
        ),
      ),
      'nothing when it was not measured',
    );
  });
  it('shows the time to the last byte when the run’s own time is given, and only then', () => {
    const data = {
      status_code: 200,
      ttfb_ms: 240,
      request: { headers: {} },
      response: { headers: {} },
    };
    assert.match(
      String(exchangeCard(data, 1350)),
      /Time to last byte<\/span><b class="mono">1\.35 s/,
    );
    assert.doesNotMatch(String(exchangeCard(data)), /Time to last byte/);
    assert.doesNotMatch(String(exchangeCard({ ...data, ttfb_ms: undefined }, 1350)), /last byte/);
  });
  it('says when the certificate expires, and in red when it is close or gone', () => {
    const card = (days: number) =>
      String(
        exchangeCard({
          status_code: 200,
          tls: {
            version: 'TLS 1.3',
            subject: 'x.test',
            not_after: '2030-01-02T00:00:00Z',
            days_left: days,
          },
          request: { headers: {} },
          response: { headers: {} },
        }),
      );
    assert.match(card(90), /chip ok">in 90 days/);
    assert.match(card(20), /chip warn">in 20 days/);
    assert.match(card(3), /chip bad">in 3 days/);
    assert.match(card(1), /in 1 day</, 'singular');
    assert.match(card(-2), /chip bad">2 days ago/);
    assert.match(card(90), /2030-01-02/);
  });
  it('says where a failed request stopped', () => {
    const out = String(
      exchangeCard({ failed_phase: 'wait', remote_addr: '10.0.0.1:443', request: { headers: {} } }),
    );
    assert.match(out, /waiting for the first byte/);
    assert.match(out, /10\.0\.0\.1:443/);
    assert.match(out, /sent nothing back/, 'with what that usually means');
  });
  it('shows nothing for an older run that kept no exchange', () => {
    assert.equal(exchangeCard({ status_code: 200 }), '');
  });
  it('says the address is the proxy’s, and what DNS, Connect and Proxy tunnel mean through it', () => {
    const out = String(
      exchangeCard({
        status_code: 200,
        url: 'https://x.test/',
        proxy_addr: '10.0.0.9:3128',
        request: { headers: {} },
        response: { headers: {} },
      }),
    );
    assert.match(out, /Through the proxy/);
    assert.match(out, /10\.0\.0\.9:3128/);
    assert.match(out, /Proxy tunnel is the time the proxy took/);
    assert.ok(!out.includes('Answered by'));
  });
  it('names a stop while the proxy was opening a tunnel', () => {
    assert.match(
      String(
        exchangeCard({ failed_phase: 'tunnel', proxy_addr: 'p:3128', request: { headers: {} } }),
      ),
      /waiting for the proxy to open a tunnel/,
    );
  });
  it('does not claim a plain http request is measured end to end through a proxy: its Wait holds the proxy’s own lookup and connection', () => {
    const out = String(
      exchangeCard({
        status_code: 200,
        url: 'http://x.test/',
        proxy_addr: '10.0.0.9:3128',
        request: { headers: {} },
        response: { headers: {} },
      }),
    );
    assert.match(out, /inside Wait/);
    assert.ok(!out.includes('with the server, end to end'));
  });
});

describe('a redirect to a sign-in page', () => {
  const card = (data: Record<string, unknown>) => String(exchangeCard(data));
  it('says the answer is the identity provider’s, and that it came straight away', () => {
    const out = card({
      status_code: 200,
      final_url: 'https://login.microsoftonline.com/tenant/oauth2/authorize',
      redirects: {
        count: 1,
        hops: [
          {
            from: 'https://app.test/',
            to: 'https://login.microsoftonline.com/tenant/oauth2/authorize',
            status: 302,
          },
        ],
      },
      request: { headers: {} },
    });
    assert.match(out, /Sent straight to the Microsoft sign-in page/);
    assert.match(out, /not your site/);
  });
  it('says redirected, not straight away, when the sign-in comes after other redirects', () => {
    const out = card({
      status_code: 200,
      final_url: 'https://acme.okta.com/login',
      redirects: {
        count: 2,
        hops: [
          { from: 'http://app.test/', to: 'https://app.test/', status: 301 },
          { from: 'https://app.test/', to: 'https://acme.okta.com/login', status: 302 },
        ],
      },
      request: { headers: {} },
    });
    assert.match(out, /Redirected to the Okta sign-in page/);
    assert.doesNotMatch(out, /Sent straight/);
  });
  it('says nothing for an ordinary redirect', () => {
    const out = card({
      status_code: 200,
      final_url: 'https://www.app.test/',
      redirects: {
        count: 1,
        hops: [{ from: 'https://app.test/', to: 'https://www.app.test/', status: 301 }],
      },
      request: { headers: {} },
    });
    assert.doesNotMatch(out, /sign-in page/);
  });
});

describe('what the run recorded about itself', () => {
  it('shows the connection counters and the agent load', () => {
    const html = String(
      exchangeCard(
        {
          status_code: 200,
          request: { headers: {} },
          tcp: {
            rtt_ms: 12.5,
            rtt_var_ms: 3,
            retransmits: 2,
            segments_out: 40,
            retransmit_pct: 5,
            out_of_order: 1,
          },
          probe: {
            busy: true,
            cpu_pct: 96,
            load1: 7.1,
            cores: 4,
            reason: 'the machine’s CPU was 96% used',
          },
        },
        100,
      ),
    );
    assert.match(html, /Connection round trip/);
    assert.match(html, /2 of 40 \(5%\)/);
    assert.match(html, /Agent load/);
    assert.match(html, /busy/);
  });
});
