import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnose } from '../src/diagnosis';

const cleanTcp = { retransmits: 0, out_of_order: 0, segments_out: 40, segments_in: 60, rtt_ms: 20 };

test('a healthy run has nothing to say', () => {
  assert.equal(
    diagnose({ tcp: cleanTcp, probe: { busy: false } }, 'passed', {
      dns: 5,
      connect: 10,
      wait: 30,
    }),
    null,
  );
  assert.equal(diagnose(null, 'failed'), null);
});

test('a stall in wait over a clean connection points at the application', () => {
  const d = diagnose({ failed_phase: 'wait', tcp: cleanTcp }, 'failed')!;
  assert.match(d.sentence, /^Look first at the application behind the server/);
  assert.match(d.sentence, /clean/);
});

test('resent segments rank loss on the path above a plain wait stall', () => {
  const d = diagnose(
    {
      failed_phase: 'wait',
      tcp: { ...cleanTcp, retransmits: 10, retransmit_pct: 25, segments_out: 40 },
    },
    'failed',
  )!;
  assert.match(d.causes[0].text, /packet loss on the way to the server/);
  assert.match(d.sentence, /Also worth a look: .*application/);
});

test('an overloaded agent is named, and ranked below a hard failure with a clean path', () => {
  const probe = { busy: true, reason: 'the machine’s CPU was 97% used' };
  const slow = diagnose({ probe }, 'passed', { wait: 2400, connect: 50 })!;
  assert.match(slow.sentence, /the agent was overloaded/);
  assert.match(slow.sentence, /97%/);
  const failed = diagnose({ probe, failed_phase: 'wait', tcp: cleanTcp }, 'failed')!;
  assert.match(failed.causes[0].text, /application/);
  assert.match(failed.sentence, /Also worth a look: the agent was overloaded/);
});

test('status codes and proxies are read from what was recorded', () => {
  assert.match(diagnose({ status_code: 503 }, 'failed')!.sentence, /status 503/);
  assert.match(diagnose({ status_code: 404 }, 'failed')!.sentence, /the request itself/);
  const p = diagnose(
    {
      failed_phase: 'connect',
      tcp: { ...cleanTcp, to_proxy: true, retransmits: 12, retransmit_pct: 30, segments_out: 40 },
    },
    'failed',
  )!;
  assert.match(p.causes[0].text, /to the proxy/);
});

test('a slow run with no loss and a long round trip names the long path', () => {
  const d = diagnose({ tcp: { ...cleanTcp, rtt_ms: 320 } }, 'passed', { connect: 900, wait: 100 })!;
  assert.ok(d.causes.some((c) => /long network path/.test(c.text)));
});

test('counters from a reused connection or a short exchange are not read as loss', () => {
  const lossy = { ...cleanTcp, retransmits: 10, retransmit_pct: 25, segments_out: 40 };
  const reused = diagnose(
    { failed_phase: 'wait', tcp: { ...lossy, connection_reused: true } },
    'failed',
  )!;
  assert.doesNotMatch(
    reused.sentence,
    /packet loss/,
    'a reused connection’s counters cover earlier requests too',
  );
  const tiny = diagnose(
    {
      failed_phase: 'wait',
      tcp: { ...cleanTcp, retransmits: 1, retransmit_pct: 10, segments_out: 10 },
    },
    'failed',
  )!;
  assert.doesNotMatch(
    tiny.sentence,
    /packet loss/,
    'one resend in ten segments is too little to judge by',
  );
});

test('every stage a check can stop in points somewhere, including a question nobody answered', () => {
  for (const phase of ['dns', 'connect', 'tls', 'wait', 'download', 'reply']) {
    const d = diagnose({ failed_phase: phase }, 'failed');
    assert.ok(d, `no diagnosis for a failure in ${phase}`);
  }
  assert.match(diagnose({ failed_phase: 'reply' }, 'failed')!.sentence, /no answer came back/);
});

test('a run of a non-web check says which address answered', async () => {
  const { detailsCard } = await import('../src/pages.checkdetail');
  const run = { extra: { data: { remote_addr: '192.0.2.7:5432', server_version: '16.4' } } };
  const pg = String(detailsCard({ type: 'postgres', config: {} } as never, run as never));
  assert.match(pg, /Answered by <span class="mono">192\.0\.2\.7:5432<\/span>/);
  const tcp = String(detailsCard({ type: 'tcp', config: {} } as never, run as never));
  assert.match(tcp, /Answered by/);
  // web checks say it in their own request view, with the proxy when there is one
  const web = String(detailsCard({ type: 'http', config: {} } as never, run as never));
  assert.doesNotMatch(web, /Answered by/);
});
