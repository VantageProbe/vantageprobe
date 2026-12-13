import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';

// The agent hands a check's target to tools such as mtr and ping as an argument. A target that starts with "-" would be an option to
// them (mtr --filename=FILE reads a file), so it is refused when the check is saved, as well as when the agent runs it.
describe('check targets that would be options to a command-line tool', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const create = (fields: Record<string, string>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        interval_seconds: '60',
        timeout_seconds: '30',
        enabled: 'on',
        all_agents: 'on',
        ...fields,
      }),
    });

  it('refuses them for every type that runs a tool', async () => {
    for (const type of ['traceroute', 'ping', 'tcp', 'ssl', 'dns']) {
      for (const target of ['--filename=/etc/passwd', '-F', '-V', 'host\nname']) {
        const res = await create({ name: `x ${type}`, type, target });
        assert.equal(res.statusCode, 400, `${type} accepted the target ${JSON.stringify(target)}`);
        assert.match(res.body, /cannot start with|control characters|host|must/i);
      }
    }
  });

  it('refuses a browser spec that starts with a dash', async () => {
    const res = await create({
      name: 'b',
      type: 'browser',
      target: 'https://example.com',
      cfg_spec: '--config=/tmp/evil.js',
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Spec must be a relative file name/);
  });

  it('still accepts ordinary targets', async () => {
    for (const [type, target] of [
      ['traceroute', 'example.com'],
      ['ping', '192.0.2.7'],
      ['tcp', 'db.example.com:5432'],
    ] as const) {
      const res = await create({ name: `ok ${type}`, type, target });
      assert.equal(res.statusCode, 302, `${type} ${target}: ${res.statusCode}`);
    }
  });
});
