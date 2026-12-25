import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeLocator, plainFailure, statusMeaning } from '../src/explain';

// Every failed run in plain words. The browser messages are Playwright's own wording, copied from real failures.
describe('a failed run in plain words', () => {
  it('says a Playwright locator the way a person would', () => {
    assert.equal(
      describeLocator(`getByRole('button', { name: 'Pay now' })`),
      'the “Pay now” button',
    );
    assert.equal(
      describeLocator(`getByRole('link', { name: "Sign in", exact: true })`),
      'the “Sign in” link',
    );
    assert.equal(describeLocator(`getByRole('textbox')`), 'a field');
    assert.equal(describeLocator(`getByLabel('Email')`), 'the “Email” field');
    assert.equal(describeLocator(`getByText('Welcome back')`), 'the text “Welcome back”');
    assert.equal(
      describeLocator(`getByTestId('cart-total')`),
      'the element with test id “cart-total”',
    );
    assert.equal(describeLocator(`locator('#checkout .btn')`), 'the element “#checkout .btn”');
    assert.equal(describeLocator(`getByPlaceholder('Search')`), 'the field marked “Search”');
  });

  it('a click that waited for an element that never came', () => {
    const p = plainFailure('browser', 'locator.click: Timeout 30000ms exceeded.', {
      failure: {
        step: 'Pay',
        url: 'https://shop.example.com/checkout',
        detail: `locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay now' })\n`,
      },
    });
    assert.equal(
      p.headline,
      'The test waited 30 s to click the “Pay now” button, and it never appeared.',
    );
    assert.match(p.meaning[0], /page may have changed/);
    assert.equal(p.step, 'Pay');
    assert.equal(p.url, 'https://shop.example.com/checkout');
    assert.ok(p.detail, 'the whole message is kept for whoever wants the exact words');
  });

  it('a click blocked by something on top, a disabled field', () => {
    const covered = plainFailure('browser', '', {
      failure: {
        detail: `locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByText('Accept')\n    - locator resolved to <button>Accept</button>\n  - <div class="cookie-banner">…</div> intercepts pointer events\n`,
      },
    });
    assert.match(covered.headline, /to click the text “Accept”: something else was on top of it/);
    assert.match(covered.meaning[0], /pop-up or notice/);
    const disabled = plainFailure('browser', '', {
      failure: {
        detail: `locator.fill: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByLabel('Card number')\n    - element is not enabled\n`,
      },
    });
    assert.equal(
      disabled.headline,
      'The test waited 5 s to type into the “Card number” field: it was on the page but disabled.',
    );
  });

  it('assertions: not visible, the wrong text, the wrong address', () => {
    const vis = plainFailure('browser', '', {
      failure: {
        detail: `Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('Order confirmed')\nExpected: visible\nTimeout: 10000ms\nError: element(s) not found\n`,
      },
    });
    assert.equal(vis.headline, 'The text “Order confirmed” never appeared within 10 s.');
    const text = plainFailure('browser', '', {
      failure: {
        detail: `Error: expect(locator).toHaveText(expected) failed\n\nLocator:  getByTestId('total')\nExpected string: "€42.00"\nReceived string: "€0.00"\nTimeout: 5000ms\n`,
      },
    });
    assert.equal(
      text.headline,
      'The element with test id “total” said “€0.00”; the test expected “€42.00”.',
    );
    const url = plainFailure('browser', '', {
      failure: {
        detail: `Error: expect(page).toHaveURL(expected) failed\n\nExpected pattern: /dashboard/\nReceived string:  "https://app.example.com/login?next=%2Fdashboard"\n`,
      },
    });
    assert.match(url.headline, /ended up at https:\/\/app\.example\.com\/login/);
    assert.match(url.meaning[0], /sign-in page/);
  });

  it('the test author’s own words come first', () => {
    const p = plainFailure('browser', 'Error: Checkout button should be available', {});
    assert.equal(p.headline, 'Checkout button should be available.');
  });

  it('pages that do not open, and tests that run out of time', () => {
    const dns = plainFailure(
      'browser',
      'page.goto: net::ERR_NAME_NOT_RESOLVED at https://shop.example.com/',
      {},
    );
    assert.equal(
      dns.headline,
      'The browser could not open the page: the address of shop.example.com could not be found (the name did not resolve).',
    );
    assert.match(dns.meaning[0], /DNS/);
    const ff = plainFailure('browser', 'page.goto: NS_ERROR_CONNECTION_REFUSED', {});
    assert.match(ff.headline, /refused the connection/);
    const cert = plainFailure(
      'browser',
      'page.goto: net::ERR_CERT_DATE_INVALID at https://old.example.com/',
      {},
    );
    assert.match(cert.headline, /did not trust the certificate of old\.example\.com/);
    const slow = plainFailure('browser', 'page.goto: Timeout 30000ms exceeded.', {});
    assert.equal(slow.headline, 'The page did not finish loading within 30 s.');
    const tt = plainFailure('browser', 'Test timeout of 60000ms exceeded.', {
      failure: { step: 'Search' },
    });
    assert.equal(tt.headline, 'The test ran past its time limit of 60 s, in the step “Search”.');
    const strict = plainFailure(
      'browser',
      `locator.click: Error: strict mode violation: getByRole('button', { name: 'Buy' }) resolved to 2 elements:`,
      {},
    );
    assert.match(strict.headline, /^2 elements on the page match the “Buy” button/);
  });

  it('a device of a matrix is named', () => {
    const p = plainFailure('browser', 'Pixel 7: locator.click: Timeout 5000ms exceeded.', {});
    assert.match(p.headline, /^On Pixel 7: the test waited 5 s/);
  });

  it('HTTP and API: the status in words, the step that failed, the phase it stopped in', () => {
    const s = plainFailure('http', 'unexpected HTTP status 503', { status_code: 503 });
    assert.equal(
      s.headline,
      'The server answered 503 (Service Unavailable) instead of the answer the check expects.',
    );
    assert.match(s.meaning[0], /overloaded/);
    const api = plainFailure('api', 'step "Log in": unexpected HTTP status 401', {});
    assert.equal(api.step, 'Log in');
    assert.equal(
      api.headline,
      'In the step “Log in”: the server answered 401 (Unauthorized) instead of the answer the check expects.',
    );
    assert.match(api.meaning[0], /credentials/);
    const wait = plainFailure(
      'http',
      'Connected to 203.0.113.9:443, but nothing came back for 10.0 s (waiting for the first byte)',
      {
        failed_phase: 'wait',
      },
    );
    assert.equal(
      wait.headline,
      'Connected to 203.0.113.9:443, but nothing came back for 10.0 s (waiting for the first byte).',
    );
    assert.match(wait.meaning[0], /application behind it/);
    const body = plainFailure('http', 'response does not contain "In stock"', {});
    assert.equal(body.headline, 'It answered, but without “In stock”, which the check looks for.');
    assert.deepEqual(statusMeaning(418)[0], 'a refusal');
  });

  it('says what the network library reports in words, and where it was going once', () => {
    const cases: [string, string][] = [
      [
        'dial tcp 10.0.0.5:5432: connect: connection refused',
        'Could not connect to 10.0.0.5:5432: connection refused.',
      ],
      [
        'Could not connect to 10.0.0.5:443: dial tcp 10.0.0.5:443: connect: connection refused',
        'Could not connect to 10.0.0.5:443: connection refused.',
      ],
      [
        'Could not connect to shop.test:443: dial tcp [2001:db8::7]:443: connect: network is unreachable',
        'Could not connect to shop.test:443: network is unreachable.',
      ],
      [
        'dial tcp 203.0.113.89:443: i/o timeout',
        'Could not connect to 203.0.113.89:443: no answer in time.',
      ],
      ['dial tcp: i/o timeout', 'Could not connect: no answer in time.'],
      [
        'The DNS lookup of nope.test failed: dial tcp: lookup nope.test on 127.0.0.11:53: no such host',
        'The DNS lookup of nope.test failed: no such host (asked 127.0.0.11:53).',
      ],
      [
        'dial tcp: lookup nope.test on [fd00::1]:53: server misbehaving',
        'The name nope.test could not be looked up: server misbehaving (asked [fd00::1]:53).',
      ],
      ['command output does not match', 'Command output does not match.'],
    ];
    for (const [error, said] of cases) assert.equal(plainFailure('tcp', error, {}).headline, said);
  });

  it('other checks keep their own sentence and gain what it points at', () => {
    const dns = plainFailure('dns', 'lookup shop.example.com: no such host', {});
    assert.equal(dns.headline, 'The name shop.example.com could not be looked up: no such host.');
    assert.match(dns.meaning[0], /DNS/);
    const tcp = plainFailure('tcp', 'dial tcp 10.0.0.5:5432: connect: connection refused', {});
    assert.match(tcp.meaning[0], /nothing is listening/);
    assert.equal(
      plainFailure('http', 'Timeout after 30000 ms', {}).headline,
      'Nothing came back within 30 s.',
    );
    const none = plainFailure('ping', '', {});
    assert.equal(none.headline, 'The run failed without a message.');
  });
});
