# Troubleshooting

Start with `docker compose logs controlplane agent`, `GET /healthz` (`{"ok":true,"rls":true}`) and the audit log (Admin → Audit log).

**Anything wrong with an agent: start with `agent doctor`.** Run it on the agent's machine (`docker exec vantageprobe-agent agent doctor`). It checks the settings, the way to the control plane, the certificate, the token, the clock, the spool folder and the tools, and says how to fix each. See [Agents](agents.md#checking-an-agent). The Agents page also lists what needs attention on each agent.

## Installing

**`password authentication failed for user "synthetics"`.** The `pgdata` volume was created with an earlier `POSTGRES_PASSWORD`. Postgres keeps the password it was first started with. Put the old password back in `.env`, or, if there is nothing to keep, `docker compose down -v` (this deletes the data), then `up` again.

**The control plane logs `waiting for the evidence store`.** It is waiting for your S3-compatible store to accept connections and exits only after 90 seconds. A wrong key or bucket is reported at once and is not retried.

**502 from the load balancer right after `up`.** The replicas are still starting. They report healthy on `/healthz` when ready.

## Agents

**The agent never appears, or shows offline.** Check `CONTROL_URL` is reachable from the agent (`curl <CONTROL_URL>/healthz` from the same host or container) and that the token is the one shown when the agent was created; a rotated token invalidates the old one. The agent's first log lines show the control URL and the proxy it will use.

**Browser checks fail with `ERR_PROXY_CONNECTION_FAILED` for the control plane or other internal hosts.** `HTTPS_PROXY` from your shell was passed into the agent container and the internal host is not in `NO_PROXY`. Keep `controlplane` (and any internal names) in `NO_PROXY`, or unset the variable before `docker compose up`.

**The agent logs `channel: ... using HTTP only`.** The agent could not open its WebSocket to the control plane, usually because a reverse proxy in between does not pass WebSocket upgrades (`answered HTTP 404 instead of opening it`). Nothing stops working: the agent asks over HTTP instead, so a cancel or a new certificate takes a second to a minute longer to reach it, and it tries the channel again later. For nginx, pass `Upgrade` and `Connection` on `/api/v1/agent/` as in `deploy/ha-nginx.conf`; Caddy, Traefik and the Kubernetes nginx ingress pass them already. Set `AGENT_CHANNEL=off` on the agent to stop it trying.

**Certificate errors through a corporate proxy.** Add the proxy's CA certificate in **Settings → Certificates**; every agent of the team trusts it within seconds (within a minute if the agent logs that it uses HTTP only). Only when the agent cannot reach the control plane itself because of it, put it in `./certs` as PEM and set `EXTRA_CA_CERTS=/certs` on that agent. See [Operations](operations.md#corporate-proxies-and-private-certificate-authorities).

**A browser check fails but there is no video or trace.** Evidence is kept for failed browser runs only, and only until `ARTIFACT_RETENTION_DAYS`. Check Settings → Storage.

**Checks pass here but fail for users.** Compare agents on the check's page: if only one site fails, the explanation on the run page names the path from that site. For a proxy in the path, tick *Measure the network to the proxy*.

**Clock offsets or strange timestamps.** Add an `ntp` check against your time source from each agent.

**Two agents on one server have odd names.** A container's own hostname is only an id, so without `HOST_NAME` or `AGENT_NAME` an agent calls itself `agent-<first six characters>` and logs why. Give each container `-e AGENT_NAME=dallas-eu`, or `-e HOST_NAME=vm1 -e AGENT_INSTANCE=eu` for `vm1-eu`. Rename an agent any time under *Edit name and site* on its card; its past results follow. See [Agents](agents.md#agent).

## Alert channels

**Saving a channel says “Unknown field”.** A template used a name that is not a field. The list on the right of the channel editor has every field; click one to insert it. Names are lower case with underscores (`check_name`, not `checkName`).

**A webhook body is refused as invalid JSON.** After the fields are filled in, the body must parse. Keep quotes around text fields (`"message": "{{message}}"`); the preview shows the error for the firing, resolved and test examples.

**A text message channel says `HTTP 401` or `HTTP 400`.** The gateway rejected the request. The preview shows exactly what is sent (secrets stay as `{{secret.NAME}}`); check the secret names exist in the Library, the *From* number, and that the content type matches what the gateway expects. VantageProbe never sends text messages by itself: it calls the gateway or provider you configure.

**Email channel refused: “Email is not set up”.** Set `SMTP_URL` on the control plane and restart.

## Endpoint agents

**A device does not show up.** Run `vantageprobe-agent probe` on the device to see what it collects, and check the enrollment token was not revoked (Endpoints → Enroll devices). `CONTROL_URL` must be `https://` except for localhost. On Linux, `journalctl --user -u vantageprobe-endpoint -f`; on macOS, `~/Library/Logs/vantageprobe-endpoint.log`.

**Wi-Fi details are empty.** Wired connections have none. On macOS the collector reads `system_profiler` (the old `airport` tool is gone from current releases); on Windows it uses `netsh wlan`; on Linux `nmcli` or `iw`.

## Sign-in

**SSO redirects fail with a redirect URI error.** Register exactly `<PUBLIC_URL>/login/oidc/callback` with the provider, and make sure `PUBLIC_URL` is the address users type.

**Signed in but denied.** The denial says why: no matching group, a domain outside `OIDC_ALLOWED_DOMAINS`, a disabled account, or group overage (Entra leaves groups out of the token for people in very many groups). Make sure the groups claim is sent, and that the `groups` scope is in `OIDC_SCOPES` where the provider needs it. The audit log records each refusal.

**Locked out.** The built-in `ADMIN_USER` always signs in with `ADMIN_PASSWORD` in basic mode, whatever SSO is configured. If you never set one and lost the generated password (it was in the log of the first start, and in `/data/initial-admin-password` until you changed it), set `ADMIN_PASSWORD` to a new value and restart: the administrator signs in with it, and you can remove the setting after changing the password in the interface.

## Upgrades

Migrations run at startup, in order. If one fails the control plane stops with the error; restore the backup (`deploy/backup.sh`) and report it. Upgrading across the monthly-partitioning migration copies every run row once, so allow time on a very large database.

**The control plane stops with `password authentication failed` (28P01).** Postgres keeps the password it was first created with, so editing `POSTGRES_PASSWORD` in `.env` afterwards leaves the two out of step. Put the original back, or run `./deploy/set-db-password.sh` to set the new one inside Postgres. Passwords containing `@ : / # %` must be URL-encoded because they are part of `DATABASE_URL`.

**Ping and traceroute checks fail with a permission error.** The agent container needs `NET_RAW`. The compose file and the Add agent command include `--cap-add NET_RAW`; add it if you start the container another way.
