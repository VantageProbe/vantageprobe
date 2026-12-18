import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { baseUrlFor, loadConfig, productionNotes, validateConfig } from '../src/config';
import { teamRolesFromGroups } from '../src/auth';
import { testConfig } from './helpers';

describe('config', () => {
  it('production mode refuses a header sign-in that gives every user viewer on every team', () => {
    const header = { authMode: 'header' as const, proxySecret: 'a-long-enough-secret' };
    assert.doesNotThrow(() => validateConfig(testConfig(header)));
    assert.throws(
      () => validateConfig(testConfig({ ...header, production: true })),
      /AUTH_VIEWER_GROUP/,
    );
    assert.doesNotThrow(() =>
      validateConfig(testConfig({ ...header, production: true, viewerGroup: 'staff' })),
    );
    assert.doesNotThrow(() =>
      validateConfig(testConfig({ ...header, production: true, teamGroupPrefix: 'vp-' })),
    );
    assert.equal(loadConfig().production, false);
  });
  it('production mode says out loud what is left off, and says nothing elsewhere', () => {
    assert.deepEqual(productionNotes(testConfig({ production: false })), []);
    const bare = productionNotes(testConfig({ production: true }));
    assert.equal(bare.length, 2);
    assert.match(bare.join(' '), /AUDIT_STREAM_URL/);
    assert.match(bare.join(' '), /DATABASE_ADMIN_URL/);
    assert.deepEqual(
      productionNotes(
        testConfig({
          production: true,
          auditStreamUrl: 'https://siem.example.com/in',
          databaseAdminUrl: 'postgresql://admin@db/vp',
        }),
      ),
      [],
    );
  });
  it('refuses header sign-on without a proxy secret', () => {
    assert.throws(
      () => validateConfig(testConfig({ authMode: 'header', proxySecret: '' })),
      /AUTH_PROXY_SECRET/,
    );
    assert.throws(
      () => validateConfig(testConfig({ authMode: 'header', proxySecret: 'short' })),
      /AUTH_PROXY_SECRET/,
    );
    assert.doesNotThrow(() =>
      validateConfig(testConfig({ authMode: 'header', proxySecret: 'a-long-enough-secret' })),
    );
    assert.doesNotThrow(() => validateConfig(testConfig({ authMode: 'basic', proxySecret: '' })));
  });

  it('reads per-team roles from group names', () => {
    const m = teamRolesFromGroups(
      ['x', 'p:a:viewer', 'p:a:admin', 'p:b-c:viewer', 'p:bad', 'q:z:admin', 'p::admin'],
      'p:',
    );
    assert.deepEqual([...m.entries()].sort(), [
      ['a', 'admin'],
      ['b-c', 'viewer'],
    ]);
    assert.equal(teamRolesFromGroups(['p:a:admin'], '').size, 0);
  });
});

describe('loadConfig reads the environment', () => {
  const KEYS = [
    'AUTH_MODE',
    'PORT',
    'PUBLIC_URL',
    'RELEASE_BASE',
    'RUN_RETENTION_DAYS',
    'MAX_REQUESTS_PER_RUN',
    'API_RATE_PER_MIN',
    'AGENT_RATE_PER_MIN',
    'PUBLIC_RATE_PER_MIN',
    'ARTIFACT_MAX_GB',
    'AUDIT_RETENTION_DAYS',
    'AUDIT_STREAM_URL',
    'AUDIT_STREAM_SECRET',
    'AUDIT_ANCHOR_MINUTES',
    'OIDC_ALLOWED_DOMAINS',
    'OIDC_DEFAULT_ROLE',
    'OIDC_AUTO_CREATE',
    'AUTH_HEADER_USER',
    'SEED_DEFAULT_CHECK',
    'RLS_REQUIRED',
    'OIDC_ISSUER',
    'BOOTSTRAP_AGENT_NAME',
    'BOOTSTRAP_AGENT_SITE',
    'JOB_RETENTION_DAYS',
    'DB_POOL_MAX',
  ];
  const saved: Record<string, string | undefined> = {};
  const withEnv = (vars: Record<string, string>) => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, vars);
    return loadConfig();
  };
  before(() => {
    for (const k of KEYS) saved[k] = process.env[k];
  });
  after(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('has the documented defaults', () => {
    const c = withEnv({});
    assert.deepEqual(
      [
        c.port,
        c.authMode,
        c.runRetentionDays,
        c.maxRequestsPerRun,
        c.apiRatePerMin,
        c.agentRatePerMin,
        c.publicRatePerMin,
        c.artifactMaxGb,
        c.auditRetentionDays,
      ],
      [8080, 'basic', 90, 3000, 600, 1200, 300, 0, 0],
    );
    assert.deepEqual(
      [
        c.bootstrapAgentName,
        c.bootstrapAgentSite,
        c.seedDefaultCheck,
        c.rlsRequired,
        c.oidcDefaultRole,
        c.oidcAutoCreate,
        c.headerUser,
      ],
      ['', 'hq', false, false, 'viewer', true, 'x-forwarded-user'],
    );
  });

  it('has sensible job retention and pool size, bounded', () => {
    const c = withEnv({});
    assert.deepEqual([c.jobRetentionDays, c.dbPoolMax], [1, 20]);
    assert.equal(withEnv({ DB_POOL_MAX: '100000' }).dbPoolMax, 500);
    assert.equal(withEnv({}).dbStatementTimeoutMs, 0, 'no statement limit unless asked for');
    assert.equal(withEnv({ DB_STATEMENT_TIMEOUT_MS: '30000' }).dbStatementTimeoutMs, 30000);
    assert.equal(withEnv({ DB_STATEMENT_TIMEOUT_MS: '-5' }).dbStatementTimeoutMs, 0);
    assert.equal(withEnv({ JOB_RETENTION_DAYS: '14', DB_POOL_MAX: '60' }).jobRetentionDays, 14);
  });

  it('refuses an unknown AUTH_MODE', () => {
    assert.throws(() => withEnv({ AUTH_MODE: 'ldap' }), /AUTH_MODE must be/);
  });

  it('falls back to the default for a number that is empty, negative or not a number', () => {
    for (const bad of ['', 'abc', '-5', '0', 'NaN'])
      assert.equal(withEnv({ RUN_RETENTION_DAYS: bad }).runRetentionDays, 90, JSON.stringify(bad));
    assert.equal(withEnv({ RUN_RETENTION_DAYS: '30' }).runRetentionDays, 30);
  });

  it('a limit of 0 turns the rate limits off, as documented, and bad values keep the default', () => {
    const c = withEnv({ API_RATE_PER_MIN: '0', AGENT_RATE_PER_MIN: '0', PUBLIC_RATE_PER_MIN: '0' });
    assert.deepEqual([c.apiRatePerMin, c.agentRatePerMin, c.publicRatePerMin], [0, 0, 0]);
    const d = withEnv({ API_RATE_PER_MIN: '-1', AGENT_RATE_PER_MIN: 'x', PUBLIC_RATE_PER_MIN: '' });
    assert.deepEqual([d.apiRatePerMin, d.agentRatePerMin, d.publicRatePerMin], [600, 1200, 300]);
    assert.equal(withEnv({ API_RATE_PER_MIN: '90.7' }).apiRatePerMin, 90);
  });

  it('keeps the request cap between 100 and 20000', () => {
    assert.equal(withEnv({ MAX_REQUESTS_PER_RUN: '5' }).maxRequestsPerRun, 100);
    assert.equal(withEnv({ MAX_REQUESTS_PER_RUN: '999999' }).maxRequestsPerRun, 20000);
    assert.equal(withEnv({ MAX_REQUESTS_PER_RUN: '1500' }).maxRequestsPerRun, 1500);
  });

  it('strips trailing slashes from addresses and normalises lists and flags', () => {
    const c = withEnv({
      PUBLIC_URL: 'https://p.example.com/',
      RELEASE_BASE: 'https://mirror.example/dl/',
      OIDC_ISSUER: 'https://idp.example/',
      OIDC_ALLOWED_DOMAINS: ' Example.com, ,CORP.test ',
      OIDC_DEFAULT_ROLE: 'admin',
      OIDC_AUTO_CREATE: 'false',
      AUTH_HEADER_USER: 'X-Remote-User',
      SEED_DEFAULT_CHECK: 'true',
      RLS_REQUIRED: 'true',
    });
    assert.deepEqual(
      [c.publicUrl, c.releaseBase, c.oidcIssuer],
      ['https://p.example.com', 'https://mirror.example/dl', 'https://idp.example'],
    );
    assert.deepEqual(c.oidcAllowedDomains, ['example.com', 'corp.test']);
    assert.deepEqual(
      [c.oidcDefaultRole, c.oidcAutoCreate, c.headerUser, c.seedDefaultCheck, c.rlsRequired],
      ['admin', false, 'x-remote-user', true, true],
    );
    assert.equal(
      withEnv({ OIDC_DEFAULT_ROLE: 'root' }).oidcDefaultRole,
      'viewer',
      'anything but admin is a viewer',
    );
    assert.equal(withEnv({ AUDIT_RETENTION_DAYS: '-3' }).auditRetentionDays, 0);
    assert.equal(withEnv({ AUDIT_RETENTION_DAYS: '365' }).auditRetentionDays, 365);
    assert.equal(withEnv({}).auditAnchorMinutes, 60);
    assert.equal(
      withEnv({ AUDIT_STREAM_URL: ' syslog+tls://siem:6514 ' }).auditStreamUrl,
      'syslog+tls://siem:6514',
    );
    for (const bad of ['ftp://x', 'siem:6514', 'syslog://siem'])
      assert.throws(
        () => validateConfig(testConfig({ auditStreamUrl: bad })),
        /AUDIT_STREAM_URL/,
        bad,
      );
    assert.doesNotThrow(() =>
      validateConfig(testConfig({ auditStreamUrl: 'https://siem.example/in' })),
    );
  });
});

describe('validateConfig and baseUrlFor', () => {
  const ok = () => testConfig({ databaseUrl: 'postgresql://x', adminPassword: 'longenough1' });
  it('names what is wrong', () => {
    assert.doesNotThrow(() => validateConfig(ok()));
    assert.throws(() => validateConfig({ ...ok(), databaseUrl: '' }), /DATABASE_URL/);
    assert.throws(() => validateConfig({ ...ok(), adminPassword: 'short' }), /ADMIN_PASSWORD/);
    assert.doesNotThrow(
      () => validateConfig({ ...ok(), adminPassword: '' }),
      'unset: the first start generates one',
    );
    assert.throws(() => validateConfig({ ...ok(), metricsToken: 'tiny' }), /METRICS_TOKEN/);
    assert.throws(() => validateConfig({ ...ok(), secretsKey: 'nothex' }), /SECRETS_KEY must be/);
    assert.doesNotThrow(() => validateConfig({ ...ok(), secretsKey: 'ab'.repeat(32) }));
    assert.throws(
      () => validateConfig({ ...ok(), secretsKeyPrevious: 'ab'.repeat(32) + ',zz' }),
      /SECRETS_KEY_PREVIOUS/,
    );
    assert.throws(
      () =>
        validateConfig({
          ...ok(),
          s3Endpoint: 'not a url',
          s3Bucket: 'b',
          s3AccessKey: 'a',
          s3SecretKey: 's',
        }),
      /S3_ENDPOINT must be a URL/,
    );
    assert.throws(() => validateConfig({ ...ok(), s3Endpoint: 'http://s3:9000' }), /S3_BUCKET/);
    assert.doesNotThrow(() =>
      validateConfig({
        ...ok(),
        s3Endpoint: 'http://s3:9000',
        s3Bucket: 'b',
        s3AccessKey: 'a',
        s3SecretKey: 's',
      }),
    );
  });

  it('prefers a real PUBLIC_URL, and the address a request came in on when PUBLIC_URL is localhost', () => {
    const req = (host?: string) => ({ protocol: 'https', headers: { host } });
    assert.equal(
      baseUrlFor({ publicUrl: 'https://mon.corp.example' }, req('10.0.0.5:8080')),
      'https://mon.corp.example',
    );
    assert.equal(
      baseUrlFor({ publicUrl: 'http://localhost:8080' }, req('mon.corp.example')),
      'https://mon.corp.example',
    );
    assert.equal(
      baseUrlFor({ publicUrl: 'http://localhost:8080' }, req('localhost:8080')),
      'http://localhost:8080',
    );
    assert.equal(baseUrlFor({ publicUrl: '' }, req('a.example')), 'https://a.example');
    assert.equal(baseUrlFor({ publicUrl: '' }, req(undefined)), '');
    assert.equal(baseUrlFor({ publicUrl: 'not a url' }, req('a.example')), 'not a url');
  });
});
