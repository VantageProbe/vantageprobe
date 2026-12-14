import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { parseCerts } from '../src/certstore';
import { sha256 } from '../src/auth';
import { ADMIN, AGENT_AUTH, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';

// A throwaway self-signed CA made for this test (its key was never kept).
const CA = `-----BEGIN CERTIFICATE-----
MIIBuDCCAV2gAwIBAgIUGYurrLAuxg9uIB9KjGZKgwm8ehAwCgYIKoZIzj0EAwIw
MTEdMBsGA1UEAwwURXhhbXBsZSBUZXN0IFJvb3QgQ0ExEDAOBgNVBAoMB0V4YW1w
bGUwHhcNMjYxMjEyMjIwNTE1WhcNMzYxMjA5MjIwNTE1WjAxMR0wGwYDVQQDDBRF
eGFtcGxlIFRlc3QgUm9vdCBDQTEQMA4GA1UECgwHRXhhbXBsZTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABNWYbYOzwLY/2BdqqQPWiyn6ey5iUv9JWCOLyed/RmQ4
/vqZHK/YBGqBE/LFFMFwHTboQqsFRlg2ZiGgd7Wv2ESjUzBRMB0GA1UdDgQWBBSs
wSayL9wC3g3H7przxOKAOz/MdDAfBgNVHSMEGDAWgBSswSayL9wC3g3H7przxOKA
Oz/MdDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQD49Xu0gJdS
unHfS8JAkXDSYO2bSBywMBiVTbeUasR31AIhAI+oVJbvV64GZYTh9uMCJtI7+NqH
u+tFklSuL6nZ/Dmq
-----END CERTIFICATE-----
`;

describe('certificates as pasted', () => {
  it('reads a PEM certificate, and the same one pasted as bare base64', () => {
    const p = parseCerts(`\r\n${CA}`);
    assert.ok('certs' in p);
    assert.equal(p.certs.length, 1);
    const c = p.certs[0];
    assert.equal(c.cn, 'Example Test Root CA');
    assert.ok(c.isCa);
    assert.match(c.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.equal(c.subject, c.issuer);
    const bare = CA.replace(/-----[A-Z ]+-----/g, '');
    const q = parseCerts(bare);
    assert.ok('certs' in q && q.certs[0].fingerprint === c.fingerprint);
  });
  it('refuses a private key, junk, and nothing', () => {
    const key = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n';
    const k = parseCerts(CA + key);
    assert.ok('error' in k && /private key/.test(k.error));
    assert.ok('error' in parseCerts('hello there'));
    assert.ok('error' in parseCerts('   '));
    assert.ok(
      'error' in parseCerts('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'),
    );
  });
});

describe('the team certificate store', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const add = (headers: Record<string, string>, pem: string, name = '') =>
    ctx.app.inject({
      method: 'POST',
      url: '/settings/certificates',
      headers: { ...headers, ...form },
      payload: enc({ name, pem }),
    });
  const trust = (etag?: string, auth = AGENT_AUTH) =>
    ctx.app.inject({
      url: '/api/v1/agent/trust',
      headers: { ...auth, ...(etag ? { 'if-none-match': etag } : {}) },
    });

  it('starts empty, and agents get an empty set with an ETag', async () => {
    const r = await trust();
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, '');
    assert.ok(r.headers.etag);
    assert.equal((await trust(String(r.headers.etag))).statusCode, 304);
    const page = await ctx.app.inject({ url: '/settings/certificates', headers: ADMIN });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /No certificates yet/);
    assert.match(page.body, /aria-current="page">Certificates/);
  });

  it('an administrator adds one; agents get it, and a new ETag', async () => {
    const before = String((await trust()).headers.etag);
    const r = await add(ADMIN, CA, 'Corporate root');
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Added 1 certificate/);
    assert.match(r.body, /Corporate root/);
    assert.match(r.body, /itself \(a root\)/);
    const t = await trust(before);
    assert.equal(t.statusCode, 200);
    assert.match(t.body, /BEGIN CERTIFICATE/);
    assert.equal(t.headers['content-type'], 'application/x-pem-file');
    assert.notEqual(t.headers.etag, before);
    assert.equal((await trust(String(t.headers.etag))).statusCode, 304);
    // the same again is not a second entry
    assert.match((await add(ADMIN, CA)).body, /1 was already here/);
    const n = await ctx.db.query('SELECT count(*)::int AS n FROM trusted_cas');
    assert.equal(n.rows[0].n, 1);
  });

  it('refuses a private key and keeps nothing of it', async () => {
    const r = await add(
      ADMIN,
      `${CA}-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----\n`,
    );
    assert.equal(r.statusCode, 400);
    assert.match(r.body, /private key/);
    assert.ok(!r.body.includes('BEGIN EC PRIVATE KEY'));
    const n = await ctx.db.query(
      `SELECT count(*)::int AS n FROM trusted_cas WHERE pem LIKE '%PRIVATE%'`,
    );
    assert.equal(n.rows[0].n, 0);
  });

  it('a viewer sees the list but cannot add or remove', async () => {
    const page = await ctx.app.inject({ url: '/settings/certificates', headers: VIEWER });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Corporate root/);
    assert.ok(!page.body.includes('Add a certificate'));
    assert.equal((await add(VIEWER, CA)).statusCode, 403);
    const id = (await ctx.db.query('SELECT id FROM trusted_cas LIMIT 1')).rows[0].id;
    const del = await ctx.app.inject({
      method: 'POST',
      url: `/settings/certificates/${id}/delete`,
      headers: { ...VIEWER, ...form },
    });
    assert.equal(del.statusCode, 403);
  });

  it('another team’s agents do not get this team’s certificates', async () => {
    const org = (
      await ctx.db.query(
        `INSERT INTO orgs (slug, name) VALUES ('other-team', 'Other') RETURNING id`,
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO agents (name, token_hash, org_id) VALUES ('other-agent', $1, $2)`,
      [sha256('tok-other'), org],
    );
    const r = await trust(undefined, { authorization: 'Bearer tok-other' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body, '');
  });

  it('removing it takes it away from the agents', async () => {
    const t = await trust();
    const id = (await ctx.db.query('SELECT id FROM trusted_cas LIMIT 1')).rows[0].id;
    const del = await ctx.app.inject({
      method: 'POST',
      url: `/settings/certificates/${id}/delete`,
      headers: { ...ADMIN, ...form },
    });
    assert.equal(del.statusCode, 200);
    assert.match(del.body, /Removed Corporate root/);
    const after = await trust(String(t.headers.etag));
    assert.equal(after.statusCode, 200);
    assert.equal(after.body, '');
    // the log is written once the answer has gone out, so it may land a moment after the request returns
    const read = () =>
      ctx.db.query(
        `SELECT action, target, outcome FROM audit_log WHERE action LIKE 'trusted_ca.%' ORDER BY id`,
      );
    let audit = await read();
    for (
      let i = 0;
      i < 50 &&
      !audit.rows.some((r) => r.action === 'trusted_ca.remove' && r.outcome === 'success');
      i++
    ) {
      await new Promise((r) => setTimeout(r, 20));
      audit = await read();
    }
    assert.ok(audit.rows.some((r) => r.action === 'trusted_ca.add'));
    const removed = audit.rows.filter((r) => r.action === 'trusted_ca.remove');
    assert.deepEqual(
      removed.map((r) => [r.outcome, r.target]),
      [
        ['denied', 'Corporate root'], // the viewer who tried, earlier: what they tried to remove is named too
        ['success', 'Corporate root'],
      ],
    );
  });
});
