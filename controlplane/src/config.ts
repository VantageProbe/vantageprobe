export type AuthMode = 'basic' | 'header';

export interface Config {
  port: number;
  databaseUrl: string;
  /** An owner connection used only to run migrations at start; when set, DATABASE_URL can be a least-privileged login role. */
  databaseAdminUrl: string;
  artifactDir: string;
  publicUrl: string;
  authMode: AuthMode;
  adminUser: string;
  adminPassword: string;
  viewerUser: string;
  viewerPassword: string;
  headerUser: string;
  headerGroups: string;
  /** Header mode: the reverse proxy must send this in X-Proxy-Secret, so headers sent straight to the port are refused. */
  proxySecret: string;
  adminGroup: string;
  viewerGroup: string;
  /** Header mode: groups named `<prefix><team-slug>:admin` or `:viewer` give a role in that team only. Empty = off. */
  teamGroupPrefix: string;
  /** OpenID Connect sign-in (any standards-compliant provider). Off unless OIDC_ISSUER is set. */
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  oidcScopes: string;
  oidcGroupsClaim: string;
  oidcAdminGroup: string; // members become site administrators
  oidcTeamGroupPrefix: string; // `<prefix><team-slug>:admin|viewer` groups give a role in that team
  oidcDefaultTeam: string; // everyone who signs in gets OIDC_DEFAULT_ROLE here (optional)
  oidcDefaultRole: 'admin' | 'viewer';
  oidcAllowedDomains: string[]; // restrict sign-in to these email domains (optional)
  oidcAutoCreate: boolean; // create an account on first sign-in
  oidcButton: string;
  bootstrapAgentToken: string;
  /** When no token is set, the one made on the first start is kept in this file for the agent beside the control plane to read (empty: none is made). */
  bootstrapTokenFile: string;
  bootstrapAgentName: string;
  bootstrapAgentSite: string;
  seedDefaultCheck: boolean;
  /** A fresh install watches itself (checks, real-user site, app entry) when PUBLIC_URL names a reachable address. SELF_MONITOR=false turns it off. */
  selfMonitor: boolean;
  runRetentionDays: number;
  artifactRetentionDays: number;
  maxRequestsPerRun: number;
  /** Finished and expired jobs are deleted after this many days. Scheduling no longer reads job history, so this only bounds the table. */
  jobRetentionDays: number;
  /** Most connections the control plane opens to Postgres. */
  dbPoolMax: number; // requests of one browser run that are stored (the waterfall), the rest are only counted
  artifactKeepPassedDays: number; // evidence of passing runs is dropped after this many days (failures keep ARTIFACT_RETENTION_DAYS)
  artifactMaxGb: number; // 0 = no cap; over it the oldest evidence is removed first
  rollupRetentionDays: number;
  rollupDailyRetentionDays: number;
  endpointRetentionDays: number;
  /** The name endpoint agents resolve to time DNS. Set it where outside names do not resolve (an internal-DNS-only network), or every device reads as failing. */
  endpointDnsProbe: string;
  s3Endpoint: string; // set to keep evidence in an S3-compatible store (SeaweedFS, Ceph, Garage, a cloud store, …) instead of ARTIFACT_DIR
  s3Bucket: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3Region: string;
  s3Prefix: string;
  /** Agents upload evidence straight to the store with links the control plane issues (the control plane then never carries the bytes). Off unless every agent can reach the store. */
  s3DirectUpload: boolean;
  /** The address agents use for those links when it differs from `s3Endpoint`. */
  s3PublicEndpoint: string;
  maxArtifactMb: number;
  testsDir: string;
  testsRemote: string;
  smtpUrl: string;
  /** 64 hex characters (openssl rand -hex 32). Encrypts team secrets; without it the secret manager is off. */
  secretsKey: string;
  secretsLegacyRead: boolean; // read a secret saved before it was bound to its team (re-bound at start-up); off refuses the old form
  secretsKeyPrevious: string; // comma-separated old keys, tried for decryption and migrated to the current key at startup
  /** Bearer token for the all-teams /metrics endpoint. Empty = that endpoint is off (team tokens still work on /api/v1/org/metrics). */
  metricsToken: string;
  /** Requests per minute per API token, per agent or device, and per address for public pages. 0 = no limit. */
  /** Refuse to start (and report not ready) when row-level security is not active, instead of falling back to query filters alone. */
  rlsRequired: boolean;
  /** Audit events older than this many days are deleted. 0 (the default) keeps them forever. */
  auditRetentionDays: number;
  /** Push audit events to a receiver outside VantageProbe: https://…, syslog+tls://host:port or syslog://host:port. Empty = off. */
  auditStreamUrl: string;
  /** Signs webhook deliveries (X-VantageProbe-Signature). */
  auditStreamSecret: string;
  /** How often the head of the chain is sent as an anchor. */
  auditAnchorMinutes: number;
  /** Where release files (agent archives, installers' downloads) are fetched from; a mirror for air-gapped sites. */
  releaseBase: string;
  apiRatePerMin: number;
  agentRatePerMin: number;
  publicRatePerMin: number;
  /** Real-user reports: per address per minute, per site per minute, and days kept. */
  rumRatePerMin: number;
  rumSiteRatePerMin: number;
  rumRetentionDays: number;
  /** Compare incidents with public routing data (RIPEstat): 'off' (default) or 'ripestat'. */
  outsideData: 'off' | 'ripestat';
  /** Refuse alert destinations on private networks (WEBHOOK_BLOCK_PRIVATE). Link-local addresses are always refused. */
  webhookBlockPrivate: boolean;
  /** Which peers may say who the client is with X-Forwarded-For: 'true', 'false', or a comma list of addresses, CIDRs and the names loopback, linklocal, uniquelocal. */
  trustedProxies: string;
  /** VANTAGEPROBE_ENV=production: refuse to start with settings that are only safe on a trusted machine. */
  production: boolean;
  /** How long a check's "usual duration" is reused between results (alert rules that compare with it). 0 works it out every time. */
  baselineCacheSeconds: number;
  smtpFrom: string;
}

const env = process.env;
const int = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

/** Like int, but 0 is a real answer ("off"): only an unset, negative or non-numeric value falls back to the default. */
const intOrZero = (v: string | undefined, d: number) => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : d;
};

export function loadConfig(): Config {
  const authMode = (env.AUTH_MODE ?? 'basic') as AuthMode;
  if (authMode !== 'basic' && authMode !== 'header') {
    throw new Error(`AUTH_MODE must be "basic" or "header", got "${authMode}"`);
  }
  const cfg: Config = {
    port: int(env.PORT, 8080),
    databaseUrl: env.DATABASE_URL ?? '',
    databaseAdminUrl: env.DATABASE_ADMIN_URL ?? '',
    artifactDir: env.ARTIFACT_DIR ?? './artifacts',
    publicUrl: (env.PUBLIC_URL ?? '').replace(/\/$/, ''),
    authMode,
    adminUser: env.ADMIN_USER ?? 'admin',
    adminPassword: env.ADMIN_PASSWORD ?? '',
    viewerUser: env.VIEWER_USER ?? 'viewer',
    viewerPassword: env.VIEWER_PASSWORD ?? '',
    headerUser: (env.AUTH_HEADER_USER ?? 'x-forwarded-user').toLowerCase(),
    headerGroups: (env.AUTH_HEADER_GROUPS ?? 'x-forwarded-groups').toLowerCase(),
    proxySecret: env.AUTH_PROXY_SECRET ?? '',
    adminGroup: env.AUTH_ADMIN_GROUP ?? 'vantageprobe-admins',
    viewerGroup: env.AUTH_VIEWER_GROUP ?? '',
    teamGroupPrefix: env.AUTH_TEAM_GROUP_PREFIX ?? '',
    oidcIssuer: (env.OIDC_ISSUER ?? '').replace(/\/$/, ''),
    oidcClientId: env.OIDC_CLIENT_ID ?? '',
    oidcClientSecret: env.OIDC_CLIENT_SECRET ?? '',
    oidcScopes: env.OIDC_SCOPES ?? 'openid profile email',
    oidcGroupsClaim: env.OIDC_GROUPS_CLAIM ?? 'groups',
    oidcAdminGroup: env.OIDC_ADMIN_GROUP ?? '',
    oidcTeamGroupPrefix: env.OIDC_TEAM_GROUP_PREFIX ?? '',
    oidcDefaultTeam: env.OIDC_DEFAULT_TEAM ?? '',
    oidcDefaultRole: env.OIDC_DEFAULT_ROLE === 'admin' ? 'admin' : 'viewer',
    oidcAllowedDomains: (env.OIDC_ALLOWED_DOMAINS ?? '')
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
    oidcAutoCreate: env.OIDC_AUTO_CREATE !== 'false',
    oidcButton: env.OIDC_BUTTON ?? 'Sign in with SSO',
    bootstrapAgentToken: env.BOOTSTRAP_AGENT_TOKEN ?? '',
    bootstrapTokenFile: env.BOOTSTRAP_AGENT_TOKEN_FILE ?? '',
    bootstrapAgentName: env.BOOTSTRAP_AGENT_NAME ?? '', // empty: the agent takes its server's name when it first reports in
    bootstrapAgentSite: env.BOOTSTRAP_AGENT_SITE ?? 'hq',
    seedDefaultCheck: env.SEED_DEFAULT_CHECK === 'true',
    selfMonitor: env.SELF_MONITOR !== 'false',
    runRetentionDays: int(env.RUN_RETENTION_DAYS, 90),
    artifactRetentionDays: int(env.ARTIFACT_RETENTION_DAYS, 14),
    jobRetentionDays: int(env.JOB_RETENTION_DAYS, 1),
    dbPoolMax: Math.min(500, int(env.DB_POOL_MAX, 20)),
    maxRequestsPerRun: Math.min(20000, Math.max(100, int(env.MAX_REQUESTS_PER_RUN, 3000))),
    artifactKeepPassedDays: int(env.ARTIFACT_KEEP_PASSED_DAYS, 2),
    artifactMaxGb: intOrZero(env.ARTIFACT_MAX_GB, 0),
    rollupRetentionDays: int(env.ROLLUP_RETENTION_DAYS, 400),
    rollupDailyRetentionDays: int(env.ROLLUP_DAILY_RETENTION_DAYS, 1825),
    endpointRetentionDays: int(env.ENDPOINT_RETENTION_DAYS, 14),
    endpointDnsProbe: /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(
      (env.ENDPOINT_DNS_PROBE ?? '').trim(),
    )
      ? (env.ENDPOINT_DNS_PROBE ?? '').trim()
      : 'example.com',
    s3Endpoint: env.S3_ENDPOINT ?? '',
    s3Bucket: env.S3_BUCKET ?? '',
    s3AccessKey: env.S3_ACCESS_KEY ?? '',
    s3SecretKey: env.S3_SECRET_KEY ?? '',
    s3Region: env.S3_REGION ?? 'us-east-1',
    s3Prefix: env.S3_PREFIX ?? 'evidence/',
    s3DirectUpload: /^(1|true|on|yes)$/i.test(env.S3_DIRECT_UPLOAD ?? ''),
    s3PublicEndpoint: env.S3_PUBLIC_ENDPOINT ?? '',
    maxArtifactMb: int(env.MAX_ARTIFACT_MB, 200),
    testsDir: env.TESTS_REPO_DIR ?? './tests-repo',
    testsRemote: env.TESTS_REMOTE ?? '',
    smtpUrl: env.SMTP_URL ?? '',
    secretsKey: env.SECRETS_KEY ?? '',
    secretsLegacyRead: !/^(off|false|0|no)$/i.test(env.SECRETS_LEGACY_READ ?? ''),
    secretsKeyPrevious: env.SECRETS_KEY_PREVIOUS ?? '',
    metricsToken: env.METRICS_TOKEN ?? '',
    rlsRequired: env.RLS_REQUIRED === 'true',
    auditRetentionDays: Math.max(0, Number(env.AUDIT_RETENTION_DAYS ?? 0) || 0),
    auditStreamUrl: (env.AUDIT_STREAM_URL ?? '').trim(),
    auditStreamSecret: env.AUDIT_STREAM_SECRET ?? '',
    auditAnchorMinutes: int(env.AUDIT_ANCHOR_MINUTES, 60),
    releaseBase: (
      env.RELEASE_BASE ?? 'https://github.com/VantageProbe/vantageprobe/releases/latest/download'
    ).replace(/\/$/, ''),
    apiRatePerMin: intOrZero(env.API_RATE_PER_MIN, 600),
    agentRatePerMin: intOrZero(env.AGENT_RATE_PER_MIN, 1200),
    publicRatePerMin: intOrZero(env.PUBLIC_RATE_PER_MIN, 300),
    rumRatePerMin: intOrZero(env.RUM_RATE_PER_MIN, 300),
    rumSiteRatePerMin: intOrZero(env.RUM_SITE_RATE_PER_MIN, 6000),
    rumRetentionDays: Math.max(1, int(env.RUM_RETENTION_DAYS, 30)),
    trustedProxies: (env.TRUSTED_PROXIES ?? 'loopback').trim(),
    baselineCacheSeconds: Math.max(0, Number(env.BASELINE_CACHE_SECONDS ?? 300) || 0),
    production: (env.VANTAGEPROBE_ENV ?? '').trim().toLowerCase() === 'production',
    webhookBlockPrivate: ['1', 'true', 'yes', 'on'].includes(
      (env.WEBHOOK_BLOCK_PRIVATE ?? '').trim().toLowerCase(),
    ),
    outsideData:
      (env.OUTSIDE_DATA ?? 'off').trim().toLowerCase() === 'ripestat' ? 'ripestat' : 'off',
    smtpFrom: env.SMTP_FROM ?? 'VantageProbe <monitor@localhost>',
  };
  return cfg;
}

export function validateConfig(cfg: Config): void {
  if (cfg.metricsToken && cfg.metricsToken.length < 16)
    throw new Error('METRICS_TOKEN must be at least 16 characters (openssl rand -hex 24)');
  if (cfg.s3Endpoint) {
    try {
      new URL(cfg.s3Endpoint);
    } catch {
      throw new Error('S3_ENDPOINT must be a URL such as http://objectstore:8333');
    }
    if (!cfg.s3Bucket || !cfg.s3AccessKey || !cfg.s3SecretKey)
      throw new Error('S3_ENDPOINT needs S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY');
  }
  for (const k of cfg.secretsKeyPrevious
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean))
    if (!/^[0-9a-fA-F]{64}$/.test(k))
      throw new Error('SECRETS_KEY_PREVIOUS must be comma-separated 64-character hex keys');
  if (cfg.secretsKey && !/^[0-9a-fA-F]{64}$/.test(cfg.secretsKey))
    throw new Error('SECRETS_KEY must be 64 hex characters (openssl rand -hex 32)');
  if (!cfg.databaseUrl) throw new Error('DATABASE_URL is required');
  if (cfg.auditStreamUrl) {
    // an audit stream that is set but cannot work must stop the start, not fail quietly for months
    let u: URL | null = null;
    try {
      u = new URL(cfg.auditStreamUrl);
    } catch {
      /* below */
    }
    if (!u || !/^(https?|syslog|syslog\+tls):$/.test(u.protocol))
      throw new Error(
        'AUDIT_STREAM_URL must be https://…, http://…, syslog+tls://host:port or syslog://host:port',
      );
    if (u.protocol.startsWith('syslog') && (!u.hostname || !u.port))
      throw new Error(
        'a syslog AUDIT_STREAM_URL needs a host and a port, e.g. syslog+tls://siem:6514',
      );
  }
  // no ADMIN_PASSWORD is fine: the first start makes an administrator with a generated one (see firstrun.ts)
  if (cfg.authMode === 'basic' && cfg.adminPassword && cfg.adminPassword.length < 8) {
    throw new Error(
      'ADMIN_PASSWORD must be at least 8 characters (or leave it unset and one is generated)',
    );
  }
  if (cfg.production && cfg.authMode === 'header' && !cfg.viewerGroup && !cfg.teamGroupPrefix) {
    throw new Error(
      'VANTAGEPROBE_ENV=production: AUTH_MODE=header with no AUTH_VIEWER_GROUP and no AUTH_TEAM_GROUP_PREFIX makes every user ' +
        'the proxy signs in a viewer on every team. Set one of them so access follows the groups your identity provider sends',
    );
  }
  if (cfg.authMode === 'header' && cfg.proxySecret.length < 16) {
    throw new Error(
      'AUTH_PROXY_SECRET (at least 16 characters) is required when AUTH_MODE=header: the reverse proxy sends it ' +
        'in X-Proxy-Secret so user headers sent straight to this port are refused (see deploy/sso-nginx.conf)',
    );
  }
}

const LOOPBACK = /^(localhost|127\.|\[?::1\]?$)/i;

/**
 * The address people and devices should use to reach this server. PUBLIC_URL when it is set and
 * means something to other machines;
 * a PUBLIC_URL of localhost (the compose default) is only right for a browser on the server itself,
 * so a request that came in on
 * another name wins. Commands shown in the interface (agents, enrollment) all go through here so
 * they agree with each other.
 */
export function baseUrlFor(
  cfg: { publicUrl: string },
  req: { protocol: string; headers: { host?: string } },
): string {
  const asked = req.headers.host ? `${req.protocol}://${req.headers.host}` : '';
  if (!cfg.publicUrl) return asked;
  try {
    if (
      asked &&
      LOOPBACK.test(new URL(cfg.publicUrl).hostname) &&
      !LOOPBACK.test(new URL(asked).hostname)
    )
      return asked;
  } catch {
    /* an unparsable PUBLIC_URL is used as given */
  }
  return cfg.publicUrl;
}
