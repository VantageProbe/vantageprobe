<div align="center">

<img src="docs/img/logo.svg" alt="" width="72" height="72">

# VantageProbe

**Know it's broken before your users do, and see exactly why.**<br>Self-hosted synthetic monitoring: browser, API and network checks from agents you run anywhere. Your data stays in your own Postgres.

[![CI](https://github.com/VantageProbe/vantageprobe/actions/workflows/ci.yml/badge.svg)](https://github.com/VantageProbe/vantageprobe/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/VantageProbe/vantageprobe?sort=semver)](https://github.com/VantageProbe/vantageprobe/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[Quick start](#quick-start) · [Documentation](#documentation) · [Releases](https://github.com/VantageProbe/vantageprobe/releases)

<img src="docs/img/overview.png" alt="VantageProbe overview: every check measured from every agent, with an alert firing" width="860">

</div>

## Why VantageProbe

Synthetic monitoring you run yourself. Browser and API checks run on agents you place anywhere. When one fails, you see the run step by step **and** the network path it took, so you know whether to call the app team or the network team.

- **Every failed run explains itself.** Video, a screenshot after each step, the Playwright trace and every request on one time axis, with a plain-language reason.
- **The network path, hop by hop.** Each check traces its route: equal-cost paths, the networks it crosses, path MTU, and real loss told apart from routers that rate-limit replies.
- **Agents that only reach out.** One small Go agent or container works behind NAT and firewalls and needs no inbound port. Measure from offices, data centres and cloud regions.
- **Tests without the boilerplate.** Record a flow in a live browser from the interface, or write plain Playwright. Steps find their target several ways, so tests survive page changes.
- **Your data stays on your servers.** Postgres and a folder or S3 bucket. No third-party service.

<table>
<tr>
<td width="50%"><img src="docs/img/readme-transaction.png" alt="Transaction view: the steps, pages and every request of a browser run on one time axis"><br><sub><b>Transaction view:</b> steps, pages and every request on one timeline</sub></td>
<td width="50%"><img src="docs/img/readme-path.png" alt="A network path where one hop is answered by two routers, with the networks crossed and the path MTU"><br><sub><b>Network path:</b> hop by hop, equal-cost routes and where loss starts</sub></td>
</tr>
</table>

## Quick start

You need Docker with Compose.

```sh
git clone https://github.com/VantageProbe/vantageprobe.git && cd vantageprobe
echo "ADMIN_PASSWORD=choose-a-long-one" > .env   # optional
docker compose up -d
```

The first `up` builds the control plane and agent images from this checkout, which takes a few minutes; later runs start in seconds. Then open <http://localhost:8080> and sign in as `admin`. If you set no password, one is generated, printed once in the log (`docker compose logs controlplane`) and kept in a file until you change it. Everything else (database password, encryption key, the bundled agent's token) is generated too.

A local agent starts with the stack. Press **Load sample data** on the Checks page for three days of history to explore, and remove it again with one click. [Getting started](docs/getting-started.md) covers HTTPS and more agents.

## How it works

```
 agents (Go · Chrome)       ─┐
                              ├── HTTPS, outbound only ──▶  control plane  ──▶  Postgres  (+ S3 or disk for evidence)
 endpoint agents (laptops)   ─┘                              UI · scheduler · alerting · API
```

Agents pull their work and post results; nothing connects in. See [Architecture](docs/architecture.md).

## Also included

<details>
<summary>More check types, real users, employee devices, alerting and automation</summary>

- **Checks:** HTTP, multi-step API, TCP, ICMP, traceroute, DNS, SSL, BGP, SSH, NTP, WebSocket, SMTP, FTP, SIP, SNMP, gRPC, databases and cron heartbeats. See [Checks](docs/checks.md).
- **Real users:** Core Web Vitals from actual visits, next to your browser checks ([Real users](docs/real-users.md)).
- **Employee devices:** an endpoint agent for laptops reports Wi-Fi, gateway, VPN and DNS, and where a slowdown starts ([Agents](docs/agents.md)).
- **Alerting:** email, SMS, Slack, Teams, PagerDuty, Opsgenie and webhooks; quorum, baselines and SLO burn-rate alerts; workflows for what happens next ([Alerting](docs/alerting.md), [Workflows](docs/workflows.md)).
- **Seeing it:** dashboards, Explore, public status pages, deploy markers, Prometheus metrics and OpenTelemetry export ([Integrations](docs/integrations.md)).
- **Automation:** API, CLI for CI gates, Terraform provider, Helm chart ([Automation](docs/automation.md), [Kubernetes](docs/kubernetes.md)).
- **Argus:** an optional, read-only assistant over your results, off until an admin connects a model, including one you host ([Argus](docs/ai.md)).

</details>

## Security and compliance

For teams that cannot send network topology or recordings of internal apps to a SaaS:

- **Self-hosted, no third-party services.** Releases can be mirrored for air-gapped sites (`RELEASE_BASE`).
- **Team isolation in the database.** Every query is scoped to a team, and Postgres row-level security enforces it underneath.
- **Your identity provider.** OpenID Connect or a trusted proxy for sign-in, SCIM for provisioning, roles you define, folder-level access ([Authentication](docs/authentication.md)).
- **An audit log you can prove.** Field-level changes in a hash chain, streamed to your SIEM with anchors of its head, so a rewrite inside the database still shows ([Audit log](docs/audit.md)).
- **Verifiable releases.** Release images are signed, with an SBOM and build provenance ([Security](docs/security.md)).

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) · [Configuration](docs/configuration.md) · [Agents](docs/agents.md) | Install, every setting, agents and installers |
| [Checks](docs/checks.md) · [Real users](docs/real-users.md) · [Vantage points](docs/vantage-points.md) · [Agent to agent](docs/agent-to-agent.md) | What you can measure, and from where |
| [Alerting and SLOs](docs/alerting.md) · [Workflows](docs/workflows.md) · [Argus and models](docs/ai.md) · [Changes and OpenTelemetry](docs/integrations.md) | Being told, and what happens next |
| [Authentication](docs/authentication.md) · [Audit log](docs/audit.md) | Roles, SSO, SCIM, audit trail |
| [Automation](docs/automation.md) · [Kubernetes](docs/kubernetes.md) | API, CLI, Terraform, Helm |
| [Deploying to a fleet](docs/enterprise.md) · [Security](docs/security.md) · [Scaling](docs/scaling.md) · [Operations](docs/operations.md) · [Architecture](docs/architecture.md) · [Troubleshooting](docs/troubleshooting.md) · [Development](docs/development.md) | Running it well |

## Contributing

Bug reports, ideas and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

Apache License 2.0. See [LICENSE](LICENSE). The interface uses the Geist and Geist Mono fonts (SIL Open Font License 1.1, in `controlplane/public/fonts/OFL.txt`), served from your server.
