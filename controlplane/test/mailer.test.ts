import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { makeMailer } from '../src/mailer';
import { deliver } from '../src/notify';
import { testConfig } from './helpers';

// Mail goes out through a real SMTP conversation, here with a small server that records what it is sent. People type the recipients and
// the subject, so a line break in them must never become a header or a command of its own.
describe('sending mail', () => {
  let server: net.Server;
  let port = 0;
  const received: string[] = [];
  const commands: string[] = [];

  before(async () => {
    server = net.createServer((socket) => {
      let inData = false;
      let message = '';
      let pending = '';
      socket.write('220 test ESMTP\r\n');
      socket.on('data', (chunk) => {
        pending += chunk.toString('latin1');
        for (let i = pending.indexOf('\r\n'); i >= 0; i = pending.indexOf('\r\n')) {
          const line = pending.slice(0, i);
          pending = pending.slice(i + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              received.push(message);
              message = '';
              socket.write('250 queued\r\n');
            } else message += `${line}\n`;
            continue;
          }
          commands.push(line);
          if (/^EHLO|^HELO/i.test(line)) socket.write('250 test\r\n');
          else if (/^DATA/i.test(line)) {
            inData = true;
            socket.write('354 go\r\n');
          } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const mailer = () =>
    makeMailer(
      testConfig({
        smtpUrl: `smtp://127.0.0.1:${port}`,
        smtpFrom: 'VantageProbe <alerts@example.test>',
      }),
    )!;

  it('has no mailer without an SMTP relay', () => {
    assert.equal(makeMailer(testConfig({ smtpUrl: '' })), undefined);
  });

  it('delivers a message with its subject, recipient and body', async () => {
    received.length = 0;
    await mailer()({
      to: 'oncall@example.test',
      subject: '[FIRING] checkout',
      text: 'The checkout is failing from dallas-dc.',
    });
    assert.equal(received.length, 1);
    assert.match(received[0], /^Subject: \[FIRING\] checkout$/m);
    assert.match(received[0], /^To: oncall@example\.test$/m);
    assert.match(received[0], /The checkout is failing from dallas-dc\./);
    assert.ok(commands.some((c) => /^RCPT TO:<oncall@example\.test>/i.test(c)));
  });

  it('does not let a line break in the subject start a header of its own', async () => {
    received.length = 0;
    await mailer()({
      to: 'oncall@example.test',
      subject: 'Down\r\nBcc: attacker@evil.test',
      text: 'x',
    });
    assert.equal(received.length, 1);
    const headers = received[0].split('\n\n')[0];
    assert.doesNotMatch(headers, /^Bcc:/im, 'a Bcc header was injected through the subject');
  });

  it('does not let a line break in a stored address reach the SMTP conversation', async () => {
    commands.length = 0;
    received.length = 0;
    const channel = {
      kind: 'email',
      url: 'oncall@example.test>\r\nRCPT TO:<attacker@evil.test',
      org_id: '00000000-0000-0000-0000-000000000000',
    } as never;
    const event = { state: 'firing', rule: 'r', message: 'm', check: 'c', agent: 'a' } as never;
    const db = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    await deliver(
      db,
      testConfig(),
      (async () => ({ ok: true, status: 200 })) as never,
      mailer(),
      channel,
      event,
    );
    assert.ok(
      !commands.some((c) => /attacker@evil\.test/i.test(c)),
      'a recipient was injected into the SMTP conversation',
    );
    // a list is split on spaces and commas, so each piece must be an address on its own: the pieces that are not are dropped
    commands.length = 0;
    const mixed = {
      ...(channel as object),
      url: 'oncall@example.test, bad>\r\nBcc: x@listed.test',
    } as never;
    await deliver(
      db,
      testConfig(),
      (async () => ({ ok: true, status: 200 })) as never,
      mailer(),
      mixed,
      event,
    );
    const rcpts = commands.filter((c) => /^RCPT/i.test(c));
    assert.deepEqual(
      rcpts.map((c) => c.toLowerCase()),
      ['rcpt to:<oncall@example.test>', 'rcpt to:<x@listed.test>'],
    );
  });
});
