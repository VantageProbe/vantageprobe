import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { labelOf, resultData, displayValue } from '../src/pages.resultdata';
import { assertHas, assertLacks, assertText } from './dom';

describe('what a run measured, for every kind of check', () => {
  it('turns keys into words and values into what they are', () => {
    assert.equal(labelOf('rtt_avg_ms'), 'Round trip avg');
    assert.equal(labelOf('days_left'), 'Days left');
    assert.equal(labelOf('host_key_sha256'), 'Host key SHA-256');
    assert.equal(labelOf('download_mbps'), 'Download');
    assert.equal(String(displayValue('offset_ms', 12.5)), '13 ms');
    assert.equal(String(displayValue('loss_pct', 2)), '2%');
    assert.equal(String(displayValue('days_left', 1)), '1 day');
    assert.equal(String(displayValue('download_mbps', 94.123)), '94.12 Mbit/s');
    assert.match(String(displayValue('passed', true)), /✓ yes/);
    assert.match(String(displayValue('signed', false)), /✗ no/);
    assert.match(
      String(displayValue('expires_at', '2027-01-02T03:04:05Z')),
      /2027-01-02 03:04:05 UTC/,
    );
    assert.match(String(displayValue('x', null)), /–/);
  });

  it('shows lists as chips and records as tables, leaves out what has a card of its own, and keeps the raw data', () => {
    const html = String(
      resultData({
        days_left: 30,
        nameservers: ['ns1.example.com', 'ns2.example.com'],
        redirects: [
          { url: 'http://a.test/', status: 301, ms: 12 },
          { url: 'https://a.test/', status: 200, ms: 40 },
        ],
        nested: { server_version: '16.2', role: 'primary' },
        api_steps: [{ name: 'x' }],
        hops: [{ ip: '1.1.1.1' }],
        vitals: { lcp_ms: 1 },
      }),
    );
    assertText(html, 'What was measured');
    assertText(html, 'Days left');
    assertText(html, '30 days');
    assertHas(html, '.chips .chip', /ns1\.example\.com/);
    assertHas(html, 'table.rtab th', /Status/);
    assertText(html, '301');
    assertText(html, 'Server version');
    assertText(html, 'Raw data');
    assertLacks(html, 'th', /Api steps|Hops|Vitals/);
    assert.equal(resultData({ api_steps: [], hops: [] }), '', 'nothing but what other cards show');
    assert.equal(resultData(null), '');
  });

  it('puts the most useful values first, and folds into a section when another card already speaks for the check', () => {
    const html = String(resultData({ zzz: 1, status_code: 200, aaa: 2 }));
    assert.ok(html.indexOf('Status code') < html.indexOf('Aaa'));
    assertHas(String(resultData({ a: 1 }, true)), 'details.allvalues summary', /Every value/);
  });

  it('escapes what a server sent', () => {
    const html = String(resultData({ banner: '<script>alert(1)</script>' }));
    assertLacks(html, 'script');
  });
});
