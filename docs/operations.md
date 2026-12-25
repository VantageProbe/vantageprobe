# Operations

## Upgrading

Pull the new images (or `git pull` and rebuild) and `docker compose up -d`. Migrations run at startup, in order, inside transactions. Take a backup first; migration 022 (monthly partitioning of `runs`) copies every run row once, so upgrade a very large installation in a quiet period.

## Backups and restore

`deploy/backup.sh /backups` dumps the database, the evidence volume and the tests-repo volume; run it nightly from cron. The three archives share a stamp but are taken **one after another, not at one point in time** — a restore can leave a run pointing at evidence or a tests tree that was not yet (or no longer) on disk, so restore a matching stamp set together. Restore with `./deploy/restore.sh /backups/db-<stamp>.dump /backups/artifacts-<stamp>.tar.gz` (and optionally the `testsrepo-<stamp>.tar.gz` into the tests volume) and restart the control plane. The script recreates the `vantageprobe_app` database role first: a dump cannot carry roles, and without it every team-isolation policy would fail to restore and the control plane would run with isolation off. With `RLS_REQUIRED=true` (the default in `docker-compose.yml`) the control plane refuses to start, and `/readyz` reports not ready, whenever row-level security is not active, so a restore that lost it cannot go unnoticed.

`./deploy/restore-test.sh` proves a restore end to end on throwaway containers: it fills one Postgres through the real migrations, dumps it, restores into a second brand-new Postgres, starts the control plane on it and compares row counts, partitions and policies. CI runs it on every push. Run it yourself after changing your backup procedure; to rehearse with your own data, restore a real dump into a spare database the same way and start a control plane against it.

If you keep evidence in S3, back up the bucket with your storage's own tools; the database holds only the paths.

## Database availability

Postgres is the one stateful part: everything else can be rebuilt or run several times (see [Architecture](architecture.md#object-storage-and-several-replicas)). The example stacks run a single Postgres; for a database that survives the loss of a machine, run a replicated Postgres (a managed service, or Patroni, Stolon or a cloud provider's HA offering) and point `DATABASE_URL` at the address that always leads to the primary: a virtual IP, a proxy such as HAProxy, or the service's own endpoint.

What the control plane does when the database fails or fails over:

- Requests that need the database fail, `/readyz` answers `503` with the reason, and `/healthz` keeps answering `200`: the process stays up and is not restarted by a liveness check.
- Agents get their work from the control plane, so while the control plane or its database is down no new checks start. What an agent already ran stays in its spool and is delivered within a minute of the control plane being back, so results of runs that were under way are not lost. The runs that would have started during the outage are a gap in the data. Agents that keep their own schedule while offline are not built yet.
- The replica that led (it holds a Postgres advisory lock) loses the lock with its connection; when the database answers again a replica takes it, within a few seconds, and scheduling resumes. Nobody has to restart anything.
- Connections are opened again on demand, so the same address working again is all the control plane needs. [`deploy/failover-test.sh`](../deploy/failover-test.sh) stops and restarts a real Postgres under a running control plane and checks all of this; CI runs it.

Rules for whatever sits between the control plane and Postgres:

- **Session pooling only.** The control plane uses session state (`SET ROLE` and settings for team isolation, an advisory lock for leadership). PgBouncer in transaction or statement mode breaks both; use session mode, or connect directly. Notifications (`LISTEN`) do not come through one either: the control plane notices that within seconds, says so in its log and on `/readyz`, and serves waiting agents and open pages on a timer meanwhile.
- **Writes go to the primary.** A read replica address will refuse the control plane's writes.
- Connection limit: each replica opens up to `DB_POOL_MAX` connections (20 by default; one of them holds or waits for the leader's lock), and one more that listens for notifications.

## Stopping a replica

On `SIGTERM` a replica lets go of everyone connected to it: open pages, waiting agents and their channels go to another replica, or come back when this one does. It finishes the requests it is answering and the alert messages it is sending, and is gone within eight seconds, less than the ten that `docker stop` allows. What does not make it is not lost: an agent sends its results again, and the next replica sends the messages that were left. So replicas can be replaced one after the other during the day.

## Knowing when VantageProbe itself is down

Alerts from inside cannot tell you the control plane is dead. Two things watch it from outside:

- **A dead-man's switch.** Set `DEADMAN_URL` to the ping address from a service such as healthchecks.io, Better Stack or Cronitor, and tell that service to alert you when no call has arrived for a few minutes. The leader calls it every minute while the database answers and no job has waited more than ten minutes for an agent. When the scheduler stops, the database is gone, or no agent is picking up work, the calls stop and the outside service tells you. Only the leader calls, so a cluster with no leader is silent too. `vantageprobe_deadman_last_ok_timestamp_seconds` shows the last success.
- **Prometheus rules.** `deploy/prometheus-alerts.yml` covers a replica not answering, no leader, several leaders and a job backlog, if you already run Prometheus.

Keep the built-in administrator account as a break-glass login: password sign-in keeps working when your single sign-on provider is down (see [Authentication](authentication.md)).

## Running as a least-privileged role

**The bundled Docker Compose stack does this by default.** The control plane runs the migrations as the database owner (`synthetics`) on a short-lived connection, then runs as `vantageprobe_rt`, a login role that owns nothing. It creates that role itself at start (`PROVISION_RUNTIME_ROLE`); its password is derived from the database password, so there is no second secret and `set-db-password.sh` carries over. An existing install switches over at its next start, with no data changes. Set `DB_ROLE_SPLIT=off` in `.env` to go back to a single owner role. With your own `DATABASE_URL` nothing changes unless you set `DATABASE_ADMIN_URL`, and the steps below apply.

Without that, the control plane connects as the role that owns the schema. That role can drop tables, read every team's rows (an owner is exempt from row-level security) and run any command, so a flaw that let SQL through would have full reach. For a stricter setup give the control plane a role that owns nothing, and keep the owner for migrations only:

```sql
-- once, as the schema owner. The group roles come from the migrations, so the first start (with DATABASE_ADMIN_URL set) runs them and then stops with a message until these grants exist
CREATE ROLE vantageprobe_rt LOGIN PASSWORD '...';
GRANT vantageprobe_system TO vantageprobe_rt;
GRANT vantageprobe_app TO vantageprobe_rt WITH INHERIT FALSE, SET TRUE;
GRANT CONNECT ON DATABASE synthetics TO vantageprobe_rt;
```

Then set `DATABASE_URL` to the new role and `DATABASE_ADMIN_URL` to the owner (see [Configuration](configuration.md)). At start the control plane runs the migrations over the admin connection, closes it, and does everything else as `vantageprobe_rt`. That role can read and write data, and cannot create or drop tables, change the schema or touch other roles. It sees all teams' rows only in the places that need to (the scheduler, sign-in, public status pages) through the `system_access` policy; a signed-in request still switches to `vantageprobe_app` with its team set, as before. The two things the control plane used to do to the schema while running, creating and dropping time partitions, are functions that run with the owner's rights and accept only the partitions retention manages.

Notes: grant `vantageprobe_app` with `INHERIT FALSE`, or team isolation would apply to the scheduler too and hide everything from it. A restore into a new Postgres loses roles, so run `deploy/restore.sh` (it recreates both group roles) and create the login role again. The test suite can run this way: `TEST_RUNTIME_ROLE=vp_rt node test/shards.mjs 3`.

## Retention and storage

Raw run rows are kept for `RUN_RETENTION_DAYS`; hourly rollups for `ROLLUP_RETENTION_DAYS`, and daily rollups for `ROLLUP_DAILY_RETENTION_DAYS`, so long-term trends outlive raw data at a fraction of the size. Evidence from failed runs is kept for `ARTIFACT_RETENTION_DAYS`, capped by `ARTIFACT_MAX_GB`. Text evidence (the Playwright report, saved pages, JSON, logs) is stored gzip-compressed and unpacked on the way out; videos, traces and pictures are already compressed and stored as they are. Settings → Storage shows what is stored, per team for site administrators, how fast evidence and the database are growing, and how long until the evidence cap is reached. It warns, in plain sentences, when the evidence disk is nearly full, evidence is near its cap or a team's quota, recent runs have lost their evidence, or evidence folders belong to no run.

<p align="center"><img src="img/storage.png" alt="Settings, Storage: what is kept, for how long, and what evidence is made of" width="720"></p>

**What evidence is made of.** For site administrators, Settings → Storage lists stored bytes by type (videos, traces, screenshots, the Playwright report's viewer app, the report page and data) and how much of each is a file with the same name and size as one in another run. Every report carries its own copy of the viewer app, so on short runs most of the bytes are the same few files repeated; the table says whether that is true on your data before you decide what to trim. It is recounted at most every six hours, because listing every file is not free on a large store.

**Per-team quota.** A site administrator can give a team an evidence quota (Settings → Storage → Evidence by team). Over it, that team's oldest evidence goes first, down to 90% of the quota, and other teams are untouched. `ARTIFACT_MAX_GB` still caps the whole store.

**Alerting on storage.** The numbers come from the hourly retention pass and are on `/metrics`: `vantageprobe_evidence_bytes{team}`, `vantageprobe_evidence_quota_bytes{team}`, `vantageprobe_storage_db_bytes`, `vantageprobe_storage_disk_free_bytes`, `vantageprobe_storage_disk_total_bytes` and `vantageprobe_storage_missing_evidence`. Alert on them in Prometheus, for example when free disk drops under 15%. See [Configuration](configuration.md).

## Corporate proxies and private certificate authorities

Set `HTTPS_PROXY` (and `NO_PROXY`) in `.env` and the agents send their http/api checks, BGP lookups, git, npm and Chrome through it, and the control plane sends webhooks through it. For a certificate authority the machines do not already trust (an internal CA, or a proxy that re-signs TLS), add it once in **Settings → Certificates**: paste the PEM text or choose the file, and every agent of the team trusts it within seconds (within a minute for an agent without its [channel](architecture.md#the-agent-channel)), with no file to copy to each agent's server and no restart. Agents fetch the set every minute (an unchanged set costs one small request), keep a copy so they still trust it after a restart while the control plane is away, and use it for http, api, SSL and gRPC checks, browser tests and git/npm. The page refuses text that holds a private key, says when a certificate expires or is a server certificate rather than a CA, and removing one stops the agents trusting it just as quickly. This is the better place for it: one list, audited, per team, the same on every agent. The agent setting below stays for one case only: the CA of the control plane itself, which an agent must trust before it can fetch anything. For that, put its certificate in `./certs` as PEM (`.pem`, `.crt` or `.cer`; convert DER with `openssl x509 -inform der -in f.cer -out f.pem`), set `EXTRA_CA_CERTS=/certs` and restart. The agent trusts it for its checks, the SSL check's chain verdict and git/npm, and imports it into Chrome's store at startup (the first agent log lines say `trust: … Chrome: 1 imported` and show the proxy). To fill `./certs` from this machine instead of manually, run `./deploy/collect-ca.sh` (the authorities added locally to this host) or `./deploy/collect-ca.sh --from proxy.corp:443` (the chain a TLS-inspecting proxy presents), and review what it copied. The stack's own service names (`controlplane`, `postgres`) are always added to `NO_PROXY`. Each http, api and browser check can override this: **Proxy** is blank (the agent's), `direct`, or a URL such as `http://user:{{secret.PROXY_PASSWORD}}@proxy.corp:3128`; **Do not require a trusted certificate** skips verification for one check. A webhook that cannot be delivered says why on **Send test**: untrusted certificate, unresolvable host, or a connection that probably needs the proxy.

## Metrics

`GET /metrics` with `METRICS_TOKEN` serves Prometheus text for all teams; a team's own API token serves `/api/v1/org/metrics`. Every series is listed in [Prometheus](integrations.md#prometheus).

## Monitoring VantageProbe itself

- **`GET /healthz`** is liveness: the process answers. **`GET /readyz`** is readiness: it answers `200` only when the database responds and the evidence store passes a write, read and delete check, and `503` with the reason otherwise. Point a load balancer or orchestrator health check at `/readyz`. The body also says which version is running and whether this replica is the leader (informational: only one replica is).
- **`GET /metrics`** (with `METRICS_TOKEN`) includes the control plane's own numbers next to the checks': `vantageprobe_leader`, `vantageprobe_jobs_oldest_pending_seconds` (how long the oldest job has waited for an agent), `vantageprobe_evidence_store_up`, `vantageprobe_http_requests_total` by status class, `vantageprobe_http_rate_limited_total`, request duration sum and count, and, with OpenTelemetry export on, `vantageprobe_otlp_pending`, `_sent_total`, `_failures_total` and `_dropped_total`.
- **[`deploy/prometheus-alerts.yml`](../deploy/prometheus-alerts.yml)** is a ready rule set for Prometheus: replica down, no leader, several leaders, jobs backlog, agent offline, alert notices given up on or piling up, evidence store down, server errors, rate limiting and OpenTelemetry export failing. Scrape every replica with job name `vantageprobe`.

## Rate limits

API tokens, agents, devices and public pages each have a per-minute limit (see `API_RATE_PER_MIN`, `AGENT_RATE_PER_MIN`, `PUBLIC_RATE_PER_MIN` in [Configuration](configuration.md)), and wrong tokens are limited per address so guessing is throttled. Limits are kept in memory per replica: they stop a runaway script or a brute-force attempt, they are not a quota system. Agents poll well below their limit.

## Health

`GET /healthz` returns `{"ok": true, "rls": true}`; `rls` shows whether row-level security is active.

## Verifying a release

Releases are built by the release workflow in this repository and can be checked without trusting anyone's say-so. Replace `v1.2.3` with the version you downloaded.

**Container images** are signed with the workflow's own identity (keyless: there is no key to steal), and carry a software bill of materials and build provenance:

```
cosign verify ghcr.io/vantageprobe/vantageprobe-controlplane:1.2.3 \
  --certificate-identity-regexp 'https://github.com/VantageProbe/vantageprobe/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
docker buildx imagetools inspect ghcr.io/vantageprobe/vantageprobe-controlplane:1.2.3 --format '{{ json .SBOM }}'
```

**Downloaded files** (agent archives, installers, the recorder, the bill of materials) are listed with their SHA-256 in `SHA256SUMS`, and that file is signed:

```
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp 'https://github.com/VantageProbe/vantageprobe/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

`vantageprobe.spdx.json` is an SPDX software bill of materials for the repository's Go modules and npm lock files. The agent is built with the standard library only (plus `golang.org/x/crypto` for SSH), so its list is short.
