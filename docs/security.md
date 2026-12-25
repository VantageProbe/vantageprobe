# Security

What VantageProbe does with data and credentials, how it is built to limit damage, and what is left to the operator. It is written to answer a security questionnaire and a data-protection review; the policy for reporting a problem is in [SECURITY.md](../SECURITY.md).

## Architecture and data flow

```
 browsers ──https──▶ control plane ◀──https── agents (data centres, clouds)
                      │      ▲   ◀──https── endpoint agents (user devices)
                      ▼      │
                  PostgreSQL   evidence store (folder or S3-compatible)
```

- **Only outbound connections from agents.** Agents and endpoint agents call the control plane; nothing connects in to them. An endpoint agent listens on `127.0.0.1` only, for the optional browser extension, and serves only a browser extension ([Agents](agents.md)).
- **One control plane you run.** There is no vendor cloud in the path: results, evidence and credentials are stored in your database and evidence store. The only outside services contacted are the ones you configure (alert destinations, an OIDC provider, an outside-view data source if you turn it on, an AI provider if you connect one).
- **Transport.** Agents refuse a plain `http://` control plane unless told to allow it for a lab, and say so. Certificates are verified; a private certificate authority is added to the agent's trust, not by disabling verification.

## What the endpoint agent collects

Run `vantageprobe-agent whatsent` on a device to see exactly what it sends. In summary:

| Category | Collected | Not collected |
|---|---|---|
| Device | hostname, operating system and build, architecture, agent version; optionally the signed-in user name (`ENDPOINT_REPORT_USER=false` turns it off) | serial numbers, hardware identifiers, installed software |
| Machine | model, manufacturer, processor, memory, disk size and free space, domain membership | files, documents, processes' contents |
| Network | connection type, Wi-Fi name and access point, signal, the adapters that are up with their addresses and gateways, DNS timing, VPN on or off | traffic content, browsing history, packet contents |
| Load | CPU and memory use | screenshots, keystrokes, microphone or camera |
| Tests | results of the tests the team assigned (timings, status, route to the tested address) | |
| Apps (optional) | with the extension installed, only for domains the team chose and the person allowed: request counts and timings per minute | pages, URLs beyond the domain, headers, cookies, content |

Packet capture on a failed check (an option on server-side checks, off by default) keeps packet **headers** only and never content.

Everything an agent sends is stored in the team's database. Retention is configurable ([Operations](operations.md#retention-and-storage)).

## Credentials and secrets

- **Passwords** are hashed with scrypt and a per-password salt. Two-factor sign-in (TOTP) is available to every user; its keys are stored encrypted.
- **API, SCIM, agent, enrollment and snapshot tokens** are stored only as SHA-256 hashes and shown once.
- **Secrets** that tests use are encrypted at rest with AES-256-GCM under `SECRETS_KEY` (a previous key can be kept during rotation with `SECRETS_KEY_PREVIOUS`), shown once, kept out of the audit log and removed from submitted results. Values can also be fetched by the agent from your own vault at run time ([Secrets](secrets.md)).
- **First start** generates the admin password and the internal secrets if none are given, writes them to files with owner-only permission and asks for a password change.
- **Sign-in** can use your identity provider (OIDC) with automatic provisioning (SCIM); see [Authentication](authentication.md).

## Authorization and isolation

- Roles and per-area permissions are built in and customizable, with per-folder permissions; every change made through the interface or the API is in the tamper-evident [audit log](audit.md).
- **Team isolation** is enforced in queries and again by PostgreSQL row-level security; a test fails if a table with an `org_id` has no policy, and isolation is tested against every registered route with another team's real identifiers.
- Public pages (status pages, shared snapshots) send a strict content security policy and expose nothing a team has not chosen to share. Evidence a browser could run is served under a `sandbox` policy. The Playwright report and its trace viewer are the exception, and they are not the agent's files: the viewer is the copy of Playwright that the image ships (the version in `tests/package-lock.json`), and only the report's data is taken from the run, after it is checked to be plain base64. A report made by a different Playwright version, or an install without the shipped viewer (`VIEWER_DIR`), is served from the run under the same sandbox, where the trace viewer cannot start; the trace file can still be downloaded.

## The agent container

The agent runs other people's web pages in Chromium, so the container is built to contain a page that gets out of the browser.

- **It runs as an ordinary user** (`pwuser`, uid 1001), not root, and the image has no setuid programs left.
- **One capability.** The agent program carries `cap_net_raw` as a file capability, permitted but not effective; the agent turns it on for itself when it starts and nothing it starts inherits it. Start the container with `--cap-drop ALL --cap-add NET_RAW`. Dropping `NET_RAW` too is allowed: the agent still starts, ping and traceroute checks fail, and `agent doctor` says why. The agent marks its own process as not dumpable, so a program of the same user cannot read its memory or its environment through `/proc`. That does not cover a container's init (`docker run --init`), which carries the same environment; test isolation, below, does.
- **Chromium keeps its sandbox.** Chromium's sandbox uses user namespaces, which Docker's default seccomp profile refuses. `deploy/agent-seccomp.json` is Docker's default profile with `clone`, `unshare` and `chroot` allowed and nothing else changed; the control plane serves it at `/install/agent-seccomp.json`. Run the container with `--security-opt seccomp=<that file>`. The agent checks at start whether the sandbox can run and logs `browser sandbox: on` or `browser sandbox: OFF` with the reason; the Agents page and `agent doctor` show it too. `BROWSER_SANDBOX=on` refuses to fall back, `off` turns it off.
- **No shared IPC with the host.** `--shm-size 1g` gives Chrome its shared memory instead of `--ipc=host`.
- Hosts that forbid unprivileged user namespaces (Ubuntu 24.04's AppArmor setting `kernel.apparmor_restrict_unprivileged_userns=1`) keep the sandbox off; the agent names that as the reason.
- Tracing from the host's network namespace (`TRACE_NETNS=host`, see [Agents](agents.md)) needs `nsenter` with `SYS_ADMIN` and `SYS_PTRACE`, run as root (`--user 0`), which gives those protections up; use the host network instead.

### One browser test from another

A browser test is code: the spec, and every npm package it uses. All tests on an agent run as the same user, so each one runs in a jail made with Landlock, the Linux kernel's own way for a program to give up access. It needs no privilege and no container setting; the profile above and Docker's default both allow it.

- **It can write** only its results folder, a home and a temporary folder of its own (deleted afterwards), and `/dev/shm`. It cannot change the tests folder or `node_modules`, so it cannot leave code there for the next test.
- **It cannot read** the spool, other runs' folders, `/run/secrets`, the file `AGENT_TOKEN_FILE` names, the cloud credential files the agent uses, or `.git` in the tests folder.
- **It cannot inspect** any process outside its own run: not the agent, the container's init or another test. From Linux 6.12 it cannot signal them either.
- **Recording in the app** runs in the same jail.

It needs Linux 5.13 or later with Landlock on. Where it cannot be used, tests still run and the agent's log, the Agents page and `agent doctor` say so; set `TEST_ISOLATION=on` to refuse browser tests instead. On macOS and Windows there is no jail.

What it does not do: tests share the agent's network, so a test can reach what the agent can reach. `/dev/shm` is shared. Before Linux 6.2 a test can empty a file it cannot write. `npm ci` runs outside the jail, with the install scripts of the packages your tests list, so review what goes into `package.json`.

A test that writes in its own folder (a saved sign-in, a download) now fails with `EACCES`: write to `testInfo.outputPath()` or `os.tmpdir()`.

## Supply chain

- Container images are signed (keyless) and carry an SBOM and build provenance; release files are listed in a signed `SHA256SUMS`; a software bill of materials is attached to each release; the endpoint installers and the self-updater refuse a file whose checksum does not match ([Operations](operations.md#verifying-a-release)).
- Dependencies are checked for licences and unused packages in CI, and the repository runs a scorecard workflow.

## Threats considered

| Threat | Mitigation |
|---|---|
| A stolen enrollment token enrolls rogue devices | Tokens are revocable and shown once; every device gets its own credential; devices can be disabled or removed; creating and revoking enrollment tokens is in the audit log |
| A compromised device credential | Scoped to that device's own reports; disable or delete the device; it cannot read other devices or any team data |
| A malicious check target makes the server or agent reach internal services | Link-local destinations (including the cloud metadata addresses of AWS, Azure, GCP, Alibaba and Oracle, in any IPv6 spelling) are always refused; private ones can be refused (`WEBHOOK_BLOCK_PRIVATE`); redirects from alert, workflow and model requests are followed one hop at a time with the same check on each; agents in containers on the host network refuse loopback targets by default, and every agent refuses link-local targets by default and any range in `AGENT_DENY_TARGETS`. The connection of those requests is made to the address that was just checked, so a hostname that changes its answer between the check and the connection (DNS rebinding) cannot redirect it. This covers the control plane's outbound requests; on an agent the guard looks at the address a target resolves to when the check starts (not redirects, and not browser checks), so an egress firewall is still the real boundary. When the control plane can reach things you would not want a team member to reach, put it behind an egress firewall as well |
| A web page talks to the endpoint agent's local port | The bridge serves only a browser extension, only on the loopback name, only JSON, with a rate limit |
| Option injection through a target or name | Values that a tool could read as an option are refused when saved and again by the agent |
| Tampering with the audit trail | Hash-chained events with an integrity check; keep the chain head elsewhere to detect removal of recent events |
| Credentials in results or logs | Redaction of credentials in API steps, results and audit events |
| A web page escapes the browser on an agent | Chromium's own sandbox, then an unprivileged user with one capability, no setuid programs, and an agent process the page cannot read |
| A browser test, or a package it uses, goes after other tests or the agent's token | Each run is in a Landlock jail: the tests folder is read-only, the spool and credential files are hidden, and processes outside the run cannot be inspected |
| A poisoned update | Updates are verified against the signed checksum list and proven to run before they replace the program |

## Hardening for a deployment

- Terminate TLS in front of the control plane, set `PUBLIC_URL`, and keep PostgreSQL and the evidence store off the public network.
- To keep the master key out of environment files and backups, wrap it with a Vault or OpenBao transit key: `openssl rand 32 | base64` gives a key, `vault write transit/encrypt/vantageprobe plaintext=<that>` wraps it, and you set `SECRETS_KEY_WRAPPED` (the `vault:v1:...` text) with `SECRETS_KMS_URL`, `SECRETS_KMS_KEY` and a token that may only decrypt with that key. The control plane unwraps it once at start and fails to start if it cannot. Cloud key services (AWS, Google, Azure) are not built in; use Vault or OpenBao in front of them if you need one.
- Set `SECRETS_KEY` explicitly and back it up with the database; use single sign-on (so your identity provider enforces multi-factor) or have people turn on two-factor sign-in.
- Run agents as shown in [The agent container](#the-agent-container): an ordinary user, `NET_RAW` only, the agent's seccomp profile so Chromium keeps its sandbox. The Linux package's service unit already restricts the endpoint agent.
- Run agents in the networks you want to test from, not on the control plane host, and keep the default of refusing loopback targets.
- Stream the audit log, with anchors of its chain head, to your SIEM (`AUDIT_STREAM_URL`, [Audit log](audit.md#streaming-to-a-receiver-outside-vantageprobe)): a copy outside VantageProbe is what proves later that nobody with database access rewrote it.

## What this document is not

It is not a certification. VantageProbe does not hold SOC 2, ISO 27001 or similar attestations, has not had an independent penetration test, and offers no FIPS-validated build; the controls above are the ones a reviewer can inspect in the code and the tests. Where your procurement needs a report, run the checks in your own environment and share the audit log, backup and access-review evidence it produces.
