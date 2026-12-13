import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage, usageText } from '../src/agentusage';
import { parseHealth } from '../src/agenthealth';

describe('what an agent says it costs to run', () => {
  it('keeps known fields, bounds the numbers and drops the rest', () => {
    const u = parseUsage({
      rss_mb: 31.24,
      heap_mb: 9.1,
      cpu_pct: 0.42,
      goroutines: 23,
      procs: 2,
      mem_limit_mb: 460,
      mem_limit_from: 'container',
      evil: '<script>',
    })!;
    assert.equal(u.rss_mb, 31.2);
    assert.equal(u.mem_limit_from, 'container');
    assert.equal((u as unknown as Record<string, unknown>).evil, undefined);
    assert.equal(parseUsage({ mem_limit_from: 'anything' }), null, 'nothing measured is no report');
    assert.equal(parseUsage({ rss_mb: -3, cpu_pct: 'x' }), null);
    assert.equal(parseUsage('nope'), null);
    assert.equal(parseUsage({ rss_mb: 10, mem_limit_from: 'rm -rf' })!.mem_limit_from, null);
  });
  it('says it in one line, with where the ceiling comes from', () => {
    assert.equal(
      usageText(
        parseUsage({ rss_mb: 31, cpu_pct: 0.42, mem_limit_mb: 460, mem_limit_from: 'container' })!,
      ),
      "31 MB of memory (kept under 460 MB, 90% of its container's limit), 0.4% of one CPU core",
    );
    assert.equal(
      usageText(
        parseUsage({
          rss_mb: 2048,
          cpu_pct: 0.01,
          mem_limit_mb: 256,
          mem_limit_from: 'AGENT_MEMORY_LIMIT_MB',
        })!,
      ),
      '2.0 GB of memory (kept under 256 MB, set by AGENT_MEMORY_LIMIT_MB), under 0.1% of one CPU core',
    );
    assert.equal(usageText(parseUsage({ rss_mb: 40 })!), '40 MB of memory');
  });
  it('travels inside the heartbeat health report', () => {
    assert.equal(parseHealth({ usage: { rss_mb: 12, cpu_pct: 1 } })?.usage?.rss_mb, 12);
    assert.equal(parseHealth({})?.usage, null);
  });
});
