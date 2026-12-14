import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tcpCard } from '../src/pages.network';
import type { RunRow } from '../src/dbtypes';

const run = (tcp: unknown) => ({ extra: { data: { tcp } }, ts: new Date() }) as unknown as RunRow;

// The connection's own counters are shown on the Network tab, not only inside the run's exchange.
describe('connection card', () => {
  it('says how many segments were sent again, and to whom', () => {
    const h = String(
      tcpCard(
        run({
          rtt_ms: 12,
          rtt_var_ms: 2,
          segments_out: 200,
          retransmits: 6,
          retransmit_pct: 3,
          to_proxy: true,
        }),
        false,
      ),
    );
    assert.match(h, /Round trip to the proxy/);
    assert.match(h, /6<\/b> of 200 segments \(3%\)/);
    assert.match(h, /the proxy/);
  });
  it('says nothing was resent when that is so, and warns about a reused connection', () => {
    const h = String(
      tcpCard(run({ segments_out: 40, retransmits: 0, connection_reused: true }), false),
    );
    assert.match(h, /No segment had to be sent again/);
    assert.match(h, /reused/);
  });
  it('shows nothing without counters', () => {
    assert.equal(String(tcpCard(run(undefined), false)), '');
    assert.equal(String(tcpCard(run({}), false)), '');
  });
});
