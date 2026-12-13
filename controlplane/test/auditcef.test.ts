import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cefLine } from '../src/audit/cef';
import type { AuditLogRow } from '../src/dbtypes';

const row = (o: Partial<AuditLogRow>) =>
  ({
    id: 7,
    ts: new Date('2026-01-02T03:04:05.000Z'),
    org_name: 'Core',
    actor: 'ana@example.com',
    actor_type: 'user',
    action: 'check.update',
    outcome: 'success',
    resource_type: 'check',
    resource_id: 'c1',
    resource_name: 'Home | page',
    ip: '10.0.0.9',
    method: 'POST',
    path: '/checks/c1',
    request_id: 'r1',
    user_agent: 'a=b\nc',
    ...o,
  }) as unknown as AuditLogRow;

describe('audit events in Common Event Format', () => {
  it('is one line with the header fields in order, and the right severity', () => {
    const l = cefLine(row({}));
    assert.ok(!l.includes('\n'));
    const parts = l.split(/(?<!\\)\|/);
    assert.deepEqual(parts.slice(0, 5), [
      'CEF:0',
      'VantageProbe',
      'VantageProbe',
      '1',
      'check.update',
    ]);
    assert.equal(parts[6], '3');
    assert.equal(cefLine(row({ outcome: 'denied' })).split(/(?<!\\)\|/)[6], '6');
    assert.equal(cefLine(row({ outcome: 'failed' })).split(/(?<!\\)\|/)[6], '7');
  });
  it('escapes pipes in the header and equals signs and line breaks in the extension', () => {
    const l = cefLine(row({}));
    assert.match(l, /Home \\\| page/);
    assert.match(l, /requestClientApplication=a\\=b\\nc/);
    assert.match(l, /rt=1767323045000/);
    assert.match(l, /suser=ana@example\.com/);
  });
  it('leaves out what an event does not have', () => {
    assert.ok(!cefLine(row({ ip: null as unknown as string })).includes('src='));
  });
});

import { after, before } from 'node:test';
import { ADMIN, makeApp, type TestCtx } from './helpers';

describe('the CEF download', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  it('is served to someone who may read the audit log, as lines of CEF', async () => {
    const r = await ctx.app.inject({ url: '/audit.cef', headers: ADMIN });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/plain/);
    for (const l of r.body.split('\n').filter(Boolean)) assert.match(l, /^CEF:0\|VantageProbe\|/);
    const page = await ctx.app.inject({ url: '/audit', headers: ADMIN });
    assert.match(page.body, /href="\/audit\.cef/);
  });
});
