# Getting started

You need a Linux, macOS or Windows machine with Docker and Compose, and about 4 GB of free memory (the agent image bundles Chrome).

## 1. Start the control plane and a local agent

```sh
git clone https://github.com/VantageProbe/vantageprobe.git && cd vantageprobe
echo "ADMIN_PASSWORD=choose-a-long-one" > .env   # optional: your own administrator password (8 characters or more)
docker compose up -d
```

The first `up` builds the control plane and agent images from this checkout, which takes a few minutes; later runs start in seconds. That is all. There is nothing to configure first: the first start makes the database password, the key that encrypts team secrets, and the token the bundled agent signs in with, and keeps them in Docker volumes. Without `ADMIN_PASSWORD` it also makes the administrator, with a password printed once in the control plane's log:

```sh
docker compose logs controlplane | grep -A3 "Sign in as"
```

Open <http://localhost:8080> and sign in as `admin` with that password. The interface asks you to change it (Settings, Your account). The password is also kept in `/data/initial-admin-password` inside the control plane's container until you do, and the file is deleted when you change it. The bundled agent registers itself.

To choose any of these yourself, copy `.env.example` to `.env` and set them; anything you set wins over what the first start would have made:

| Variable | What it does |
|---|---|
| `ADMIN_PASSWORD` | the administrator's password (8+ characters), instead of a generated one |
| `PUBLIC_URL` | the address people will use, for example `https://vantageprobe.example.com`. It is used in emailed links and never taken from the request |
| `POSTGRES_PASSWORD` | the database password. Postgres keeps the one it first started with: change it later with `deploy/set-db-password.sh` |
| `SECRETS_KEY` | `openssl rand -hex 32`. Needed to be the same on every control plane replica; with one, a generated key in `/data/secrets.key` does the job. Back it up with your database: losing it loses the stored secrets |
| `BOOTSTRAP_AGENT_TOKEN` | `syn_` followed by `openssl rand -hex 24`, the token for the agent in the compose file |

To look around with realistic data first, open **Checks** and press **Load sample data** (shown to the admin while the team has no checks of its own). It adds three days of history from four sites, people's laptops and a second team, with three incidents to explain: a deploy that broke an API, a route from one site through the wrong network, and a BGP origin change. It opens on the Incidents page, where each one says why it happened. Everything is labelled “(demo)” and **Remove sample data** on the same page takes it all out again, without touching anything of your own. From a shell: `docker compose exec controlplane node dist/src/demo.js` (add `--remove` to take it out).

## 2. Create your first check

Checks → New check. Choose a type, a target and an interval, and **Run now**. The result appears within seconds with timings, and with video, screenshots and a request waterfall if it is a browser check that failed. Add an alert channel (Alerts, *Add a channel*: email, text message, Slack, Teams, webhook, PagerDuty or Opsgenie, each with a message you can edit and a live preview) and a rule so you are told when it fails.

## 3. Add agents where you want to measure from

Agents → Add agent shows a ready-to-run `docker run` command for another server or site. See [Agents](agents.md). To see what people experience on their laptops, enroll [endpoint agents](agents.md#endpoint-agent).

## 4. Put it behind HTTPS and sign-in

Run a reverse proxy (nginx, Caddy, Traefik) in front of port 8080 and set `CONTROLPLANE_BIND=127.0.0.1` so only the proxy can reach it. Agents keep a WebSocket open to it (`/api/v1/agent/channel`): Caddy and Traefik pass that as it is, and for nginx copy the `Upgrade` and `Connection` lines from `deploy/ha-nginx.conf`. Without them agents still work, over plain HTTP. HTTPS is also what lets a browser open a run's Playwright trace in place: the trace viewer runs on a service worker, which browsers allow only over HTTPS or on localhost. Reached over plain HTTP, the trace page says so and offers the trace to download, to open at trace.playwright.dev (in your browser, nothing uploaded) or with `npx playwright show-trace`. Then pick your sign-in: local accounts and two-factor, [OpenID Connect and SCIM](authentication.md), or header SSO. Set `SMTP_URL` to enable email alerts, invitations and password reset. Then give people the access they need under Settings → [Roles](authentication.md#roles-and-permissions): Admin and Viewer are built in, and you can define your own with a permission per area.

## Next

- [Configuration](configuration.md): every setting.
- [Checks](checks.md): types, secrets, variables, environments, device emulation.
- [API reference](automation.md#api) (also in the app, under Admin), [Audit log](audit.md).
- [Alerting, SLOs and reporting](alerting.md), [Operations](operations.md) (backups, upgrades, proxies), [Automation](automation.md) (API, CLI, Terraform, recorder).
