# Configuration

VantageProbe is configured with environment variables, set in `.env` next to `docker-compose.yml` (start from `.env.example`). Everything else is configured in the web interface.

## Control plane

| Variable | Default | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | generated | Database password. Unset, the first start makes one and keeps it in a Docker volume |
| `ADMIN_USER`, `ADMIN_PASSWORD` | `admin`, unset | Site administrator (`AUTH_MODE=basic`, password 8+ characters). Leave `ADMIN_PASSWORD` unset on a new install and one is generated: it is printed once in the control plane's log, kept in `/data/initial-admin-password` until you change it, and the interface asks you to change it (Settings, Your account) |
| `PUBLIC_URL` | empty | The address agents, devices and people use, for example `https://vantageprobe.example.com`. Used in emailed links, SSO callbacks and every command the interface shows. Empty, or `localhost`, means the address a page was opened with is used for the commands shown on screen (never for emailed links) |
| `RELEASE_BASE` | latest GitHub release | Where agent archives are downloaded from, linked on the Enroll devices page. A mirror for air-gapped sites |
| `APP_NAME` | `VantageProbe` | Name shown in the UI |
| `BOOTSTRAP_AGENT_TOKEN`, `BOOTSTRAP_AGENT_TOKEN_FILE` | generated | Token for the agent in the compose file. Unset, the control plane makes one and saves it in the file the compose file names, which the agent reads (`AGENT_TOKEN_FILE`) |
| `SMTP_URL`, `SMTP_FROM` | unset | Your relay, e.g. `smtp://user:pass@mail.corp:587`. Enables invites and password reset |
| `SECRETS_LEGACY_READ` | on | Secrets saved before they were bound to their team are still read, and are re-bound at every start. Set `off` once a start has run on every install (the log says how many were re-bound) to refuse the old form for good |
| `SECRETS_KEY_WRAPPED`, `SECRETS_KMS_URL`, `SECRETS_KMS_KEY`, `SECRETS_KMS_TOKEN` (or `SECRETS_KMS_TOKEN_FILE`) | unset | Keep the master key wrapped by a HashiCorp Vault or OpenBao transit key instead of in plain text. At start the control plane asks Vault to decrypt `SECRETS_KEY_WRAPPED` and holds the result in memory only. Use these instead of `SECRETS_KEY`, not with it. `SECRETS_KMS_MOUNT` (default `transit`) and `SECRETS_KMS_NAMESPACE` are optional. If Vault cannot be reached or refuses, the control plane does not start. See [Security](security.md) |
| `SECRETS_KEY_PREVIOUS` | unset | Comma-separated old keys. To rotate: put the current key here, set a new `SECRETS_KEY`, restart; secrets are re-encrypted at startup (the log says how many). Remove the old key afterwards |
| `DATA_DIR` | `/data` | Where the control plane keeps the files it generates on first start (`secrets.key`, `initial-admin-password`). Mount it as a volume |
| `SECRETS_KEY` | generated | 64 hex characters (`openssl rand -hex 32`). Encrypts team secrets and two-factor seeds. Unset, the first start makes one and keeps it in `/data/secrets.key` (never for a database that already holds encrypted data, which would become unreadable). Set it explicitly when you run more than one control plane. Losing it loses the secrets |
| `METRICS_TOKEN` | unset | Bearer token for the all-teams `/metrics` endpoint. Off when empty |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | unset | Outbound proxy for the agents (http/api checks, BGP lookups, git, npm, Chrome) and for the control plane's webhooks. Keep `controlplane` in `NO_PROXY` |
| `EXTRA_CA_CERTS`, `CA_DIR` | unset, `./certs` | A certificate authority this machine must trust before it can reach the control plane, as PEM files: put them in `./certs` and set `EXTRA_CA_CERTS=/certs`. Every other CA belongs in **Settings → Certificates**, which all of a team's agents take from the control plane |
| `AUTH_MODE` | `basic` | `header` for single sign-on (see below) |
| `VANTAGEPROBE_ENV` | unset | Set to `production` and the server refuses to start with settings that are only safe on a trusted machine: a non-local `http://` `PUBLIC_URL`, and `AUTH_MODE=header` with neither `AUTH_VIEWER_GROUP` nor `AUTH_TEAM_GROUP_PREFIX` (which makes every user the proxy signs in a viewer on every team). Without it these stay as they are (the first is a startup warning). The defaults will change in the next major release |
| `AUTH_PROXY_SECRET` | unset | Required when `AUTH_MODE=header` |
| `AUTH_ADMIN_GROUP`, `AUTH_VIEWER_GROUP` | `vantageprobe-admins`, unset | Site-wide groups from the identity provider |
| `AUTH_TEAM_GROUP_PREFIX` | unset | Per-team roles: groups named `<prefix><team-slug>:admin` or `:viewer`, e.g. `vantageprobe:net-ops:admin` |
| `RUN_RETENTION_DAYS` | `90` | How long raw run rows are kept |
| `ROLLUP_RETENTION_DAYS` | `400` | How long hourly rollups (runs, passed, flaky, avg/p95/max duration per check and agent) are kept |
| `ROLLUP_DAILY_RETENTION_DAYS` | `1825` | How long daily rollups are kept. They are built from the hourly ones once a day is over, outlive them, and feed `GET /checks/:id/trend` (a day's p95 is read from a summary of its run times, within about 1%) |
| `ARTIFACT_RETENTION_DAYS` | `14` | How long failed-run videos, traces and screenshots are kept |
| `ARTIFACT_KEEP_PASSED_DAYS` | `2` | How long evidence of a passing run is kept, should any exist |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | unset | Keep evidence in an S3-compatible bucket you host (SeaweedFS, Ceph, Garage, a cloud store, …) instead of `ARTIFACT_DIR`. Also `S3_REGION` (`us-east-1`) and `S3_PREFIX` (`evidence/`). A missing bucket is created at startup, and a write, read and delete are checked so a wrong key is a clear error |
| `S3_DIRECT_UPLOAD` | off | With a bucket, agents send evidence straight to it: the control plane hands out one short-lived upload link per file and checks afterwards that everything arrived, but never carries the bytes. Needs the bucket to be reachable from the agents. If an agent cannot use it (older agent, link refused), it sends the archive through the control plane as before |
| `S3_PUBLIC_ENDPOINT` | `S3_ENDPOINT` | The address agents use to reach the bucket, when it differs from the one the control plane uses (for example an internal name inside a cluster and a public name outside) |
| `ARTIFACT_MAX_GB` | `0` | Disk cap for evidence (0 = none). Over it, the oldest goes first, down to 90% |
| `AGENT_IMAGE` | `ghcr.io/vantageprobe/vantageprobe-agent:latest` | Image named in the “Add agent” command; set it if you mirror the image |
| `VIEWER_USER`, `VIEWER_PASSWORD` | `viewer`, unset | An optional built-in read-only account (basic mode) |
| `AUTH_HEADER_USER`, `AUTH_HEADER_GROUPS` | `x-forwarded-user`, `x-forwarded-groups` | Header names your sign-on proxy sends (header mode) |
| `AUDIT_RETENTION_DAYS` | `0` | Delete audit events older than this many days. `0` keeps them forever |
| `AUDIT_STREAM_URL` | *(off)* | Push every audit event, and an anchor of the chain head, to a receiver outside VantageProbe: `https://…`, `syslog+tls://host:port` or `syslog://host:port`. See [Audit log](audit.md#streaming-to-a-receiver-outside-vantageprobe) |
| `AUDIT_STREAM_SECRET` | *(none)* | Signs each webhook delivery (`X-VantageProbe-Signature`, HMAC-SHA256) |
| `AUDIT_ANCHOR_MINUTES` | `60` | How often the verified head of the chain is sent as an anchor |
| `BOOTSTRAP_AGENT_NAME`, `BOOTSTRAP_AGENT_SITE` | empty, `hq` | Name and site of the agent that uses `BOOTSTRAP_AGENT_TOKEN`. With no name, the agent takes the name of its server the first time it connects (set `HOST_NAME` to that name in a container; a container's own hostname is just an id). Starting again, or starting on a restored backup, is safe: the token identifies the agent, so an agent that was renamed or disabled in the interface keeps its name and state, a changed token for the same name replaces the old token, and a name that another agent already has is reported in the log and left alone |
| `SEED_DEFAULT_CHECK` | `false` | Create one example check on a brand-new install |
| `BASELINE_CACHE_SECONDS` | `300` | How long a check's "usual duration" (what *Slower than usual* rules compare with) is reused between results. It is built from two weeks of runs, so reusing it for minutes changes nothing a person would notice and saves reading those runs for every result. `0` works it out every time |
| `SELF_MONITOR` | `true` | On a brand-new install whose `PUBLIC_URL` is a real address (not localhost), watch VantageProbe itself: checks of `/readyz` and the sign-in page, a real-user site for its own pages and an entry in the apps people use. Made once, never recreated after you delete them. `false` turns it off. On an existing install, an administrator can press **Monitor VantageProbe itself** on the empty Checks page |
| `ENDPOINT_RETENTION_DAYS` | `14` | How long endpoint samples and test results are kept |
| `ENDPOINT_DNS_PROBE` | `example.com` | The name endpoint agents resolve to time DNS. Set it to a name your network can resolve (for example one on your internal DNS) where outside names are blocked, or every device reads as having failing DNS |
| `MAX_ARTIFACT_MB` | `200` | Largest evidence upload accepted from an agent |
| `JOB_RETENTION_DAYS` | `1` | How long finished and expired scheduling jobs are kept. Scheduling does not read them, so this only bounds the table |
| `DB_POOL_MAX` | `20` | Most connections this replica opens to Postgres (up to 500). Keep replicas × this under Postgres' `max_connections` |
| `DB_STATEMENT_TIMEOUT_MS` | `0` (off) | Cancel any one database statement that runs longer than this many milliseconds. Applies to the runtime connections only, never to migrations. A request also waits at most 15 seconds for a free connection, and connections use TCP keep-alive so a dropped one is noticed |
| `MAX_REQUESTS_PER_RUN` | `3000` | Most requests kept per browser run (100–20000). A run that made more shows "the first N of T". The test runner on the agent has its own cap, `MONITOR_MAX_REQUESTS` (default 3000) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `DATABASE_ADMIN_URL` | *(empty)* | An owner connection used only to run migrations at start. With it set, `DATABASE_URL` can be a role that owns nothing: [Running as a least-privileged role](operations.md#running-as-a-least-privileged-role) |
| `DB_ROLE_SPLIT` | `on` | Bundled Compose stack only: run the control plane as the least-privileged `vantageprobe_rt` role and keep the owner for migrations. `off` runs everything as the owner. Ignored when `DATABASE_URL` is set |
| `PROVISION_RUNTIME_ROLE` | `false` (set by the Compose entrypoint) | Create or refresh the login role named in `DATABASE_URL` from the `DATABASE_ADMIN_URL` connection at start, and grant it the runtime roles. Needs `DATABASE_ADMIN_URL` |
| `DEADMAN_URL` | unset | A web address the leader calls every `DEADMAN_INTERVAL_SECONDS` (default 60) while VantageProbe is doing its job, for a dead-man's-switch service (healthchecks.io, Better Stack, Cronitor) that alerts you when the calls stop. Calls are withheld while the database does not answer or a job has waited more than `DEADMAN_MAX_BACKLOG_SECONDS` (default 600) for an agent. See [Operations](operations.md) |
| `RLS_REQUIRED` | `false` (`true` in `docker-compose.yml`) | Refuse to start, and report not ready, when row-level security is not active. Set `false` only if your database user cannot create roles (a managed Postgres), in which case team isolation rests on query filters alone |
| `API_RATE_PER_MIN`, `AGENT_RATE_PER_MIN`, `PUBLIC_RATE_PER_MIN` | `600`, `1200`, `300` | Requests per minute per API token, per agent or device, and per address for public status and snapshot pages. Over the limit the answer is `429` with `Retry-After`. Wrong tokens are limited per address (30 a minute for the API, 60 for agents). `0` turns a limit off. Limits are per replica |
| `RUM_RATE_PER_MIN`, `RUM_SITE_RATE_PER_MIN`, `RUM_RETENTION_DAYS` | `300`, `6000`, `30` | [Real users](real-users.md): reports per minute per address and per site (0 turns a limit off), and how many days reports are kept |
| `WEBHOOK_BLOCK_PRIVATE` | `false` | Refuse alert destinations on private networks (RFC 1918, loopback, unique-local, carrier-grade NAT). Link-local addresses, where cloud instances keep their credentials, are always refused. Turn it on when every receiver is on the public internet and some people who may edit alerts are not site administrators. |
| `TRUSTED_PROXIES` | `loopback` | Which peers may say, with `X-Forwarded-For`, which client a request came from. The default believes a proxy on the same machine and nobody else, so nobody can pick the address that rate limits and the audit log see. Behind a reverse proxy, give its address or CIDR range (`uniquelocal` means every private range, which is wrong where clients themselves arrive from a private gateway; the HA compose file and the Helm chart set it because their proxy is on a private network), `true` to believe every peer (not for a control plane that is reachable directly), or `false` behind no proxy. |
| `OUTSIDE_DATA` | `off` | `ripestat` adds a *Seen from outside* section to incidents from public BGP data (see [Checks](checks.md#seen-from-outside)). It sends the target's address and an AS number to RIPEstat |
| `TRACE_URL_TEMPLATE` | unset | Turns a run's trace id into a link, for example `https://tempo.example.com/trace/{{trace_id}}` |
| `CONTROLPLANE_PORT`, `CONTROLPLANE_BIND` | `8080`, `0.0.0.0` | Published port and interface |
| `TESTS_REMOTE` | unset | Also push every test deploy to this git remote |

OpenTelemetry export is configured with the standard variables: `OTEL_EXPORTER_OTLP_ENDPOINT` (an OTLP/HTTP collector such as `http://collector:4318`; off when empty), `OTEL_EXPORTER_OTLP_HEADERS` (`key=value,key=value`, for an API key) and `OTEL_SERVICE_NAME` (default `vantageprobe`). See [Changes and OpenTelemetry](integrations.md).

OpenID Connect has its own variables, listed in [Authentication](authentication.md#openid-connect).

## Agent

Agent settings: `CONTROL_URL`, `AGENT_TOKEN`, `AGENT_NAME` (the name to ask for), `HOST_NAME` (the server's name, for containers), `AGENT_INSTANCE` (suffix when several agents share a server), `AGENT_SITE`, `BROWSER_SLOTS` (parallel browser runs, default 1: a second browser at once slows both; the next one waits its turn and the run page says how long it waited), `MONITOR_SCREENSHOTS` (`all`, the default, keeps every screenshot a test takes on purpose; `failure` keeps only the one of a failed run, whatever the test asks), `TESTS_GIT_URL` / `TESTS_GIT_BRANCH` (pull tests from your own repo instead of the control plane), `AGENT_MEMORY_LIMIT_MB` and `AGENT_CPUS` (the ceiling the agent keeps itself under; see [what the agent costs to run](agents.md#what-the-agent-costs-to-run)).

More agent settings: `MAX_CONCURRENT` (checks run at once besides browsers, default 20), `BROWSER_SLOTS` (browser checks at once, default 1), `MANUAL_SLOTS` (on-demand tests started with Run now at once, any kind, default 2: they never wait behind scheduled checks), `TESTS_SYNC` (`controlplane` or `git`), `TESTS_SYNC_INTERVAL` and `TESTS_GIT_INTERVAL` (seconds between pulls), `TRUST_SYNC` (`off` keeps the agent from taking the team's certificates from Settings → Certificates) and `TRUST_SYNC_INTERVAL` (seconds between fetches, default 60; with the channel open a change arrives at once), `AGENT_CHANNEL` (`off` keeps the agent on HTTP only, without the [WebSocket](architecture.md#the-agent-channel) it otherwise opens to hear of cancels, viewers and changes at once), `AGENT_ECHO_LISTEN` and `AGENT_ECHO_KEY` (turn this agent into the far end of voice-quality and bandwidth checks, for example `:7070`), `MTR_BIN`, `TRACEROUTE_BIN`, `NODE_BIN`, `NPM_BIN` and `CERTUTIL_BIN` (paths to tools in unusual places), `QUIET_WAIT_S` (how long a ping, trace or voice check waits for a running browser test, and a browser test for them, default 30, `0` off; see [Agents](agents.md)), `BROWSER_SANDBOX` (`auto`, the default, runs Chromium with its own sandbox when the container allows it and says why not when it does not; `on` refuses to run browsers without it; `off` never uses it; see [Security](security.md#the-agent-container)), `NETWORK_PATH` (`off` stops this agent adding the network path to checks that do not ask for it by name, for a machine that can neither open raw sockets nor run `mtr`), `RIPESTAT_URL` (a mirror of the RIPEstat API for BGP checks).

Endpoint-agent settings are in [Agents](agents.md#endpoint-agent).

### Settings you can change in the interface

An administrator can set the **public address** under Settings → Server, so a new install does not need `PUBLIC_URL` in the environment. The environment always wins: when `PUBLIC_URL` is set, the page shows it as fixed. Saving a new address is recorded in the audit log.
