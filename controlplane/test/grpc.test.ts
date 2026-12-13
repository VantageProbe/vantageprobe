import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertText } from './dom';

describe('gRPC health checks', () => {
  let ctx: TestCtx;
  const base = { interval_seconds: '60', timeout_seconds: '60', enabled: 'on', all_agents: 'on' };
  const post = (payload: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({ ...base, type: 'grpc', ...payload }),
    });
  const cfgOf = async (slug: string) =>
    (await ctx.db.query(`SELECT config FROM checks WHERE slug = $1`, [slug])).rows[0].config;
  const page = async (slug: string) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${(await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [slug])).rows[0].id}`,
        headers: ADMIN,
      })
    ).body;

  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('saves a check with only the settings that differ from the defaults', async () => {
    assert.equal(
      (await post({ name: 'Orders', slug: 'orders', target: 'orders.internal:50051' })).statusCode,
      302,
    );
    assert.deepEqual(await cfgOf('orders'), {});
    assert.equal(
      (
        await post({
          name: 'Payments',
          slug: 'payments',
          target: 'payments.internal:50051',
          cfg_service: 'payments.Payments',
          cfg_expect_status: 'not_serving',
          cfg_tls: 'false',
          cfg_verify: 'false',
        })
      ).statusCode,
      302,
    );
    assert.deepEqual(await cfgOf('payments'), {
      service: 'payments.Payments',
      expect_status: 'NOT_SERVING',
      tls: false,
      verify: false,
    });
  });

  it('refuses what the agent could not run', async () => {
    const refused = async (payload: Record<string, string>, message: RegExp) => {
      const r = await post({ name: 'X', slug: 'x', ...payload });
      assert.equal(r.statusCode, 400, `${JSON.stringify(payload)} was accepted`);
      assert.match(r.body, message);
    };
    await refused({ target: 'https://orders.internal' }, /GRPC target must be a host name/);
    await refused({ target: '-host:1' }, /cannot start with/);
    await refused(
      { target: 'orders.internal:50051', cfg_expect_status: 'HEALTHY' },
      /expected gRPC status/,
    );
    await refused({ target: 'orders.internal:50051', cfg_service: 'a'.repeat(201) }, /at most 200/);
    await refused(
      { target: 'orders.internal:50051', cfg_service: 'a\u0007b' },
      /control characters/,
    );
  });

  it('shows what a run found, and the form keeps the saved settings', async () => {
    await runCheck(ctx, 'payments', {
      data: {
        service: 'payments.Payments',
        serving: 'NOT_SERVING',
        grpc_status: 'OK',
        protocol: 'HTTP/2.0',
        tls_version: 'TLS 1.3',
        subject: 'payments.internal',
        issuer: 'Internal CA',
        not_after: '2027-01-01T00:00:00Z',
        days_left: 40,
      },
      duration_ms: 12,
    });
    const detail = await page('payments');
    assertText(detail, 'gRPC health');
    for (const re of [
      /payments\.Payments/,
      /NOT_SERVING/,
      /HTTP\/2\.0/,
      /payments\.internal, issued by Internal CA/,
    ])
      assert.match(detail, re);
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'payments'`)).rows[0].id;
    const edit = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${id}/edit`, headers: ADMIN })
    ).body;
    assert.match(edit, /name="cfg_tls" value="false" checked/);
    assert.match(edit, /<option value="NOT_SERVING" selected>/);
  });
});
