# Agents

VantageProbe has two kinds of agent. Both are the same Go program, both only ever call out to the control plane over HTTPS, and neither needs an inbound port.

| | **Agent** | **Endpoint agent** |
|---|---|---|
| Runs on | A server at a site you want to measure from | An employee's laptop or desktop |
| Measures | Your services: browser, API, network, BGP, protocol checks | What a person experiences: Wi-Fi, gateway, DNS, VPN, machine load, app reachability |
| Delivered as | Container image `ghcr.io/vantageprobe/vantageprobe-agent` | A single static binary per platform, from the release page |
| Why | Needs Chrome, the Playwright tests and raw sockets for its path prober (`mtr` and `ping` as fallbacks) | Must see the device's own network, which a container cannot |

## Agent

Add the agent in the interface (Agents → Add agent). Leave the name blank and it takes the name of the server it runs on the first time it connects (with `--network host` that is the host's name; otherwise pass `-e HOST_NAME=...`). **Several agents on one server** (containers side by side, or one per team) each need their own token, which is what makes them separate agents. Their names come from, in order: `AGENT_NAME` (used as written), otherwise the server's name (`HOST_NAME`, or the machine's hostname) followed by `-<AGENT_INSTANCE>` when that is set, otherwise just the server's name. The control plane makes names unique (`vm1`, `vm1-2`…), so give each container an `AGENT_NAME` or `AGENT_INSTANCE` (`-e HOST_NAME=vm1 -e AGENT_INSTANCE=eu` gives `vm1-eu`) when you want to choose. A container's own hostname is only an id, so without `HOST_NAME` or `AGENT_NAME` the agent logs a warning and calls itself `agent-<first six characters of the id>`; in Kubernetes the pod name is already readable and is used as it is. The name is only a request made the first time an agent connects: a name set in the interface is never overwritten. Name and site can be changed later under **Edit name and site** in its row on the Agents page (open it with Details); renaming also relabels its past results so it stays one line on every chart. Then run the commands it shows on that server: the first downloads the agent's seccomp profile from the control plane, the second starts the agent as an ordinary user with only the raw-socket capability (`--shm-size 1g` and `--init` keep Chrome stable; see [Security](security.md#the-agent-container) for what each flag does). Set `AGENT_IMAGE` on the control plane if you mirror the image elsewhere:

The **Agents** page lists every agent in one table, a hundred to a page. Narrow it to a state (online, offline, needs attention, disabled, not on the map, not listening for agent tests; each shows how many agents are in it), search by name, site, server or place, and order it by agent, site, last seen or version by choosing a column heading. The list starts with the agents that need a look: those that have gone quiet, then those with something wrong, then the rest, disabled ones last. Narrowing, searching and ordering apply to the whole fleet before a page is cut, the address keeps them, and the page you are on can be shared or bookmarked. **Details** on a row opens its controls: rename, set the location, disable, issue a new token, delete.

**When every agent of a check goes quiet.** A "No agent has reported for N minutes" run is recorded (one per check interval) so the board sees it. It says nothing about the target, so it is left out of availability reports and SLOs, and status pages show the check as unknown rather than down. The **No data** alert rule (*It counts as a problem when › No data*) fires when a check's newest result is this note and clears when an agent reports again; rules for failures and slowness ignore the note. An agent counts as silent after three intervals of the check or five minutes, whichever is longer; agents never seen are ignored, and one agent still reporting keeps the check running as normal. The first real result after an agent returns ends it.

```sh
curl -fsSo /etc/vantageprobe-agent-seccomp.json https://vantageprobe.example.com/install/agent-seccomp.json
docker run -d --name vantageprobe-agent --restart unless-stopped --init --shm-size 1g --network host \
  --cap-drop ALL --cap-add NET_RAW --security-opt seccomp=/etc/vantageprobe-agent-seccomp.json \
  -e CONTROL_URL=https://vantageprobe.example.com -e AGENT_TOKEN=syn_... -e AGENT_NAME=dallas-dc -e AGENT_SITE=dallas \
  -v vantageprobe-spool:/spool ghcr.io/vantageprobe/vantageprobe-agent:latest
```

Use `--network host` for the most faithful path measurements. The agent needs outbound HTTPS to the control plane and, for BGP checks, to `stat.ripe.net`. While the control plane is unreachable it keeps results and evidence in `/spool` and delivers them later ([how](architecture.md#when-results-cannot-be-sent)). One agent per **site** runs each check, with failover; a check can instead run on every agent at a site. Settings are listed in [Configuration](configuration.md#agent). Behind a proxy or a private CA, see [Operations](operations.md#corporate-proxies-and-private-certificate-authorities).

The stack in `docker-compose.yml` starts one agent next to the control plane so a fresh install has something to measure from.

### Groups: locations and clusters

Agents that share a location name form a group. The name can be a place (five agents in Chicago) or a cluster you name yourself; set it with `AGENT_SITE` or under *Edit name and group*. When you choose where a check runs, each group has two choices: **one agent per run**, where a single agent of the group does each run, the agents taking turns and another taking over if one is down, or **every agent in the group**. Use the first to measure a location once however many agents it has, and the second to compare the agents themselves.

### The path prober, and how to switch it off

On Linux the agent measures paths and path size with its own raw-socket prober (see *Traceroute settings* in [Checks](checks.md)). It is on by default (`TRACE_ENGINE=auto`) and needs no `mtr`.

**If a path looks wrong, set `TRACE_ENGINE=mtr` on the agent and restart it.** The agent then goes back to `mtr` and `ping`, exactly as before the prober existed, with nothing else to change. In Docker Compose that is `TRACE_ENGINE=mtr` under the agent's `environment:`; for a service, in its environment file. The agent's health (*Checking an agent*) says which one it is using and why. `TRACE_ENGINE=native` is the opposite: never fall back, so a trace that cannot run fails and says why.

**Rootless Podman (and other rootless containers).** A rootless container cannot trace a path. With the default user-mode network (slirp4netns, or pasta) the probes leave without their TTL and the routers' time-exceeded replies are not handed back, so the hops show as unknown and the destination answers unreliably, for `mtr` as much as for the built-in prober. On the host's network (`--network=host`) it is still not allowed to open raw sockets. The agent notices that it runs in a user namespace, says so in its health (`network_note`) and in the failure of a traceroute check, and the fix is where it runs: as root on the host's network with only the raw-socket capability, for example `sudo podman run --network=host --cap-add=NET_RAW …`, or as a service on the host (a systemd unit with `AmbientCapabilities=CAP_NET_RAW`, or run as root). Checks that do not trace a path (HTTP, DNS, TCP connect and the like) are not affected.

To compare the two from the network the agent really runs in, use the `trace` command inside the container (or on the host): `docker exec <agent container> vantageprobe-agent trace -protocol tcp -port 443 <target>`. It says whether the process is in a container, runs the built-in prober and `mtr` one after the other, and prints both tables; with the built-in prober it also logs, per hop, how many probes were sent and who answered, and every ICMP error or TCP packet from the destination that it could not match to a probe. Run it once in the container and once on the host to see whether the container's network is what changes the result.

To see what a destination really sends back to the built-in prober, set `TRACE_DEBUG=1` as well: the agent logs the last hops of every trace (each probe, whether it was answered and by whom) and every TCP packet from the destination that it could not match to a probe (ports, flags, sequence and acknowledgement numbers).

### What the agent reports about its machine

Open an agent on the *Agents* page and **The machine** shows what it runs on: the operating system and kernel, the hardware (manufacturer and model on a physical or virtual host), the processor and cores, memory (and the limit when it runs in a container with one), disk size and free space, whether it runs in a container, when the machine started, and every address it has, grouped by interface with the subnet, so internal addresses are visible too. *Address used for traffic* is the one its connections leave from, found by asking the system which route it would use; nothing is sent to do it. The agent reports this with its first check-in and again every six hours, so *reported … ago* tells you how current it is. It never includes serial numbers or MAC addresses.

### What the agent costs to run

Every agent measures itself and sends the numbers with each heartbeat: the memory the operating system gives the process, its CPU as a share of one core since the last report, and the limit it keeps itself under. Open an agent on the *Agents* page (or a device under *Devices*) and **Agent uses** says it in one line, for example *31 MB of memory (kept under 460 MB, 90% of its container's limit), 0.4% of one CPU core*. It is the agent's own measurement; a browser or an external tool it starts for a check is a separate process and is not included. `vantageprobe-agent whatsent` shows the same numbers among everything a device sends.

The limit is the Go runtime's soft memory limit: as the agent approaches it, the garbage collector works harder instead of the process growing until the kernel stops it. In a container with a memory limit the agent sets it to 90% of that limit by itself. Set `AGENT_MEMORY_LIMIT_MB` to choose one (32 or more), or `GOMEMLIMIT` as for any Go program; `AGENT_CPUS` caps how many cores it runs Go code on at once (it already follows a container's CPU limit).

## Endpoint agent

Endpoint agents report which connection a device uses (Wi-Fi or cable, and its gateway, even when a VPN is up: the connection under the tunnel is reported on its own, and the VPN's gateway is timed separately, with its own latency and loss charts and a diagnosis when the tunnel is the problem; unplugging a cable or joining another network is noticed within seconds and shown under Network changes), the Wi-Fi link (SSID, access point, signal, band, channel; a move to another access point on the same network is listed on the device page under *Access point changes* with the signal before and after, and four moves within ten minutes is called out as the device going back and forth), default gateway latency and loss (timed over TCP when a machine does not allow pings), DNS resolution time, VPN state, CPU and memory load, and run the tests you define (HTTP, TCP, DNS, ping, SSL) from the user's own network. A device's experience score (also shown for every sample on the timeline, so you can see when it dropped) is made of the connection (20: Wi-Fi signal, or full marks for a cable), the gateway (25: latency and loss), a VPN when there is one (15), DNS (15), the device itself (10: CPU and memory) and the apps (30: how many tests pass, and how fast); a part with no data is left out. Click the score to see what each part saw. The agent also traces the route to each app it tests (every 10 minutes, and again within two minutes of a failure) with the operating system's own tool, `tracert` or `traceroute`, so the device page can draw the route hop by hop to the app, with each address's owner and the loss judged the same way a check's path is. Where the tool is missing, the route is simply not shown. A device's page draws one path from its computer through Wi-Fi or cable, the gateway, a VPN when there is one and the internet to the apps people use, coloured by health, above a single timeline of every measurement. Move along the timeline (or use the arrow keys) and the path redraws for that minute, so you can scrub back to when it went wrong and see which stretch was at fault; click to hold a moment. The control plane turns each sample into a diagnosis (Wi-Fi, local network, DNS, device, or the app itself), shows it per device, and alerts when a share of devices fail the same test.

<p align="center"><img src="img/endpoint-route.png" alt="The route from a laptop to one application, hop by hop, with the network each hop belongs to" width="720"></p>

<p align="center"><img src="img/endpoint-device.png" alt="An endpoint device: experience score, Wi-Fi, gateway, VPN, DNS, CPU and memory on one timeline" width="720"></p>

**Tracing from the host, not from the container.** An agent in a container on Docker's default network traces from the container: the first hops are Docker's bridge and the host, so the path it draws is not the path the host's own traffic takes. The agent reports where its network is, and the path cards say where a trace started. Nothing is wrong with such an agent; this only matters for traceroute and path checks. Two ways to fix it:

- **The host network (the default of the bundled stack, and what other vendors' container agents also ask for).** The agent in `docker-compose.yml` runs with `network_mode: host`, so its traceroutes start at your gateway and provider. For an agent you start yourself use `docker run --network host` and pass `-e CONTROL_URL=http://127.0.0.1:8080` (there is no compose DNS on the host network, so the agent reaches the control plane on the port it publishes on the host: `http://127.0.0.1:8080` unless you changed `CONTROLPLANE_PORT`; set `AGENT_CONTROL_URL` if `CONTROLPLANE_BIND` is some other address).
  On the host network the agent can reach the host's own loopback services (a database, an admin port, the control plane's published port). To keep checks from reaching them by mistake, an agent in a container on the host network refuses a check whose target is, or resolves to, the loopback address, with an error that says so. Set `AGENT_ALLOW_LOOPBACK=true` on the agent to allow it, for instance to watch a service on the same machine through `localhost`. This guards against a stray target; it is not a security boundary, and a redirect or a name that changes its answer is not caught. An agent that is not in a container is not affected.
- **Keep the container network.** `docker compose -f docker-compose.yml -f deploy/docker-compose.bridge.yml up -d` puts the bundled agent back on the compose network. Use it on Docker Desktop (Mac, Windows), where the host network is Docker's own virtual machine: a path traced from it starts in the VM, so for a path from the computer itself install the endpoint agent on the computer. An agent that stays on its own network can still trace in the host's namespace with `TRACE_NETNS=host`, which needs `pid: host`, the `SYS_ADMIN` and `SYS_PTRACE` capabilities and the container running as root (`user: "0"`, giving up the protections in [Security](security.md#the-agent-container)) and is tried once when the agent starts; if the host refuses, traces run in the container and the agent's health says why (`network_note`).

**How each group reaches an app.** An app test's page breaks the results down by network, internet provider, operating system and why it failed, and, once devices have traced the route, shows **how each group reaches it**: for each group (set when devices are enrolled) the networks its devices cross on the way, most common route first, with the devices on each and the time to the last hop that answered. Routes are compared by the networks crossed, not by router addresses, which differ from device to device. When groups go different ways, or a group is split between two routes, the page says so: that is where to look when an app is slow only from one office.

**What people actually experience of an app.** An app test (Endpoints → App experience) is synthetic: the agent makes the request itself, on a timer. It tells you whether an app can be reached from that device, not what the person got while using it. For that, choose the apps and install the browser extension:

1. Endpoints → **Apps people use** → add the domains you care about (`payroll.example.com`, an address, or `*.example.com`). Only team admins can.
2. Install the **VantageProbe app experience** extension in the person's browser (load `endpoint-extension/` unpacked, or the release's `vantageprobe-app-experience.zip`; from a fleet tool, deploy it the way you deploy any extension). The device must run the endpoint agent.
3. The extension lists the chosen domains and **asks the person to allow each one**; until they do, the browser does not let it see that domain. It cannot see anything that is not on the list, and the control plane throws away any minute reported for a domain that is not.

Per device, domain and minute it keeps how many requests there were, how many failed (no answer, or 400 and above), and how long the first byte and the whole answer took (typical and slowest). It keeps no pages, addresses beyond the domain, headers, cookies or content. The device page shows a table of what that person's browser got from each app, and two lines on the timeline (the first byte, and the share of requests failing) beside the synthetic measurements, so a slow afternoon can be told apart from a slow network.

The extension talks only to the agent on the same computer, over `127.0.0.1` (`ENDPOINT_BRIDGE_PORT`, default 17621, off with `ENDPOINT_BRIDGE=false`). The agent serves it only to a browser extension (a web page cannot: a page's requests carry its own origin, which the agent refuses), only under the loopback name (so a page that makes the browser resolve its own name to `127.0.0.1` is refused), only as JSON, and a few hundred requests a minute at most. To serve only your own build of the extension, set `ENDPOINT_EXTENSION_IDS` to its id (comma separated for several). The extension keeps a minute until it is over, so a number appears a minute or two after the browsing, and it keeps what it could not deliver while the agent was not running, up to a thousand minutes.

**What a device is connected through.** The device page lists every network adapter that is up, with its type (Wi-Fi, Ethernet, mobile data, VPN, or a virtual adapter such as Hyper-V or WSL), its addresses and gateway, and marks the one the traffic leaves through ("in use") and the VPN tunnel on top of it. A VPN client's adapter often calls itself Ethernet (Cisco AnyConnect's does): it is recognised by its driver, not its name, and a virtual adapter is never taken for the way out while a real one exists. A connection type is never guessed from an adapter's name; when the system does not say, it is shown as "Other". On a Windows machine where PowerShell is blocked by policy the agent falls back to `route print`, the machine's own addresses, `ipconfig` and `netsh`. **When the page shows something that is not true of the machine, run `vantageprobe-agent diagnose`** on it: it prints what the agent concluded and, beside it, the raw output of the system commands the conclusion was drawn from, and sends nothing anywhere, so it can be pasted into a support request.

**What the machine is.** The device page also shows the model and manufacturer, processor and cores, memory, disk size and free space, the operating system and its build, and whether the machine is joined to a domain, a cloud directory or neither. These are sent when the agent starts and every six hours. No serial number, MAC address or anything else that identifies the machine beyond what its user sees in the system settings is collected.

**Install on one device.** Create an enrollment token under Endpoints → Enroll devices. The page then shows one command per system, already filled in with this server's address and the token, and the installer is served by the control plane itself:

```powershell
# Windows, in PowerShell as administrator
$f = "$env:TEMP\vantageprobe-install.ps1"; irm 'https://vantageprobe.example.com/install/endpoint.ps1' -OutFile $f; powershell -ExecutionPolicy Bypass -File $f -ControlUrl 'https://vantageprobe.example.com' -EnrollToken 'enr_...'
```

```sh
# macOS and Linux, as the user of the machine
curl -fsSL 'https://vantageprobe.example.com/install/endpoint.sh' | CONTROL_URL='https://vantageprobe.example.com' ENROLL_TOKEN='enr_...' sh
```

A lab without TLS is allowed with `-AllowHttp` (Windows) or `ALLOW_HTTP=1` (macOS and Linux); the page adds it for you when the address is `http://`, and says so. To run the program manually: `vantageprobe-agent endpoint --control-url https://vantageprobe.example.com --enroll-token enr_...` (no `AGENT_MODE` needed). If the page shows an address your devices cannot reach, set `PUBLIC_URL`; the scripts are also on the release page (`install-endpoint.sh`, `install-windows.ps1`).

Both installers download the archive for the platform, **verify it against the release's `SHA256SUMS` and refuse to install on a mismatch**, install the binary, write the configuration with owner-only permissions and register a per-user service (systemd user unit, launchd agent, or scheduled task at sign-in). Removal: `sh install-endpoint.sh --uninstall`.

**Updates.** Installed endpoint agents keep themselves up to date (`AUTO_UPDATE=true`, set by the installers; pass `AUTO_UPDATE=false` or `-NoAutoUpdate` to opt out). Every six hours the agent reads `LATEST` from the release location; when it is newer it downloads this platform's archive, checks it against `SHA256SUMS`, runs the new binary with `--version` to prove it works and reports the expected version, swaps it in (keeping the old one as `vantageprobe-agent.old` until the next start) and exits so the service restarts it. Anything that fails leaves the running agent untouched. A build from source (a `-dev` version) is never replaced. A checksum file only proves the download matches what the same server says, so releases built with an update signing key also publish `SHA256SUMS.ed25519`; an agent that has the key refuses an update without a valid signature, which keeps a compromised mirror from pushing code. To turn it on for your own builds: create an Ed25519 key (`openssl genpkey -algorithm ed25519`), store the private key as the repository secret `UPDATE_SIGNING_KEY` and the base64 public key (the last 32 bytes of `openssl pkey -pubout -outform DER`) as the repository variable `UPDATE_PUBLIC_KEY`. A mirror must then carry `SHA256SUMS.ed25519` too. For an air-gapped site point `UPDATE_BASE` (and, for the installers, `RELEASE_BASE` or `-UpdateBase`) at a mirror holding `LATEST`, `SHA256SUMS` and the archives; `UPDATE_INTERVAL_HOURS` changes how often it looks. The container agent is updated by pulling a new image, not by itself.

**Removal.** Linux and macOS: `sh install-endpoint.sh --uninstall`. Windows, in an elevated PowerShell: `.\install-endpoint.ps1 -Uninstall` (add `-RemoveData` to delete the device's credential too). The device then shows offline in the interface; remove it under Endpoints.

**Packages.** Releases include a Windows `.msi` (amd64 and arm64), a macOS `.pkg` (universal), and Linux `.deb` and `.rpm` packages (amd64 and arm64). They are code-signed (and the macOS package notarized) when the project that builds the release has the certificates; see [Deploying to a fleet](enterprise.md) for the signing secrets, for Intune, Jamf, Group Policy and Ansible templates, and for what each package does. If a package is unsigned, sign it with your own certificate before distributing it through a tool that requires signatures.

**What does this device send?** Run `vantageprobe-agent whatsent` on any machine: it prints the enrollment details and one sample, as they would be sent, and sends nothing.

**Install at scale.** Download the archive for each platform from the release page (`vantageprobe-agent_<os>_<arch>`), push the binary and a service definition with your own tooling (Intune, Jamf, Ansible), and run `vantageprobe-agent endpoint` with `CONTROL_URL` and `ENROLL_TOKEN` in its environment (setting `AGENT_MODE=endpoint` instead of using the subcommand does the same). Ready-made service files are in [`deploy/endpoint/`](../deploy/endpoint). To serve downloads from your own mirror (air-gapped sites), put the release files there and set `RELEASE_BASE` for the installer. An enrollment token can enroll many devices until you revoke it (Endpoints → Enroll devices); each device then keeps its own credential, and a device can be disabled or removed individually.

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_MODE` | | `endpoint` to run as an endpoint agent (the `vantageprobe-agent endpoint` subcommand sets it) |
| `CONTROL_URL` | | Control plane address |
| `AGENT_DETECT_CLOUD`, `AGENT_PROVIDER`, `AGENT_REGION`, `AGENT_LOCATION`, `AGENT_LOCATION_LABEL` | detect on | Where the agent is, for the map: see [Vantage points](vantage-points.md) |
| `AGENT_ECHO_LISTEN`, `AGENT_ECHO_ADDRESS`, `AGENT_ECHO_KEY`, `AGENT_ECHO_OPEN` | responder off | Let other agents test the path to this one: see [Agent to agent](agent-to-agent.md) |
| `ENROLL_TOKEN` | | Enrollment token; not needed after the first check-in |
| `AUTO_UPDATE` | `false` (installers: `true`) | Let the agent replace itself with newer releases |
| `AGENT_ALLOW_LINK_LOCAL` | `false` | Allow checks to link-local addresses (169.254.0.0/16, fe80::/10). Refused by default: that is where cloud instances keep their credentials |
| `AGENT_DENY_TARGETS` | *(empty)* | Comma separated CIDR ranges and addresses this agent refuses to run checks against, e.g. `10.0.0.0/8,192.0.2.7`. Judged on the address the target resolves to when the check starts; it complements an egress firewall and does not replace one. Browser, heartbeat, DNS, BGP, agent-to-agent and domain checks are not looked at |
| `AGENT_ALLOW_TARGETS` | *(empty)* | When set, this agent only runs checks to what the list names: CIDR ranges, addresses, host names (`example.com`) and subdomain suffixes (`*.example.com`), comma separated. A target passes if its name is listed or every address it resolves to is inside a listed range; a name that does not resolve is left to the check to report. Same limits as `AGENT_DENY_TARGETS` (judged when the check starts; browser, heartbeat, DNS, BGP, agent-to-agent and domain checks are not looked at), so it complements an egress firewall |
| `UPDATE_BASE` | latest GitHub release | Where `LATEST`, `SHA256SUMS` and archives are |
| `UPDATE_PUBLIC_KEY` | built in, when the release was built with one | Base64 Ed25519 public key. When set, an update is installed only if `SHA256SUMS.ed25519` (a signature over `SHA256SUMS`) verifies against it |
| `UPDATE_INTERVAL_HOURS` | `6` | How often to look (`UPDATE_INTERVAL_SECONDS` for finer steps) |
| `UPDATE_START_DELAY_SECONDS` | `120` | How long after start the first look waits |
| `ENDPOINT_STATE` | the user's configuration folder | The file where the enrolled agent keeps its identity |
| `ENDPOINT_INTERVAL_SECONDS` | `60` | Sample interval |
| `ENDPOINT_DNS_PROBE` | `example.com` | Name resolved to time DNS |
| `ENDPOINT_REPORT_USER` | `true` | Set `false` to stop reporting the signed-in user name |
| `ENDPOINT_BATTERY_SAVER` | `true` | Set `false` to keep the full schedule on battery (see below) |
| `ENDPOINT_LOW_BATTERY_PCT` | `20` | At or below this charge, on battery, the agent saves the most |
| `ENDPOINT_BRIDGE` | `true` | Set `false` to stop the agent listening for the app experience extension on 127.0.0.1 |
| `ENDPOINT_BRIDGE_PORT` | `17621` | The loopback port the extension talks to |
| `ENDPOINT_EXTENSION_IDS` | | Serve only these browser extension ids (comma separated); empty serves any extension |

**On battery.** A laptop should not lose its charge to monitoring. On battery the endpoint agent samples and runs its tests half as often and traces the route to an app only after a test fails; at or below `ENDPOINT_LOW_BATTERY_PCT` it does both a quarter as often and does not trace routes at all. Plugged in, or on a machine without a battery, nothing changes; a network change is still reported straight away. The device page shows the state (*on battery · reports every 2 min*), and the device is not called offline until three of its stretched intervals have passed. The stretch is at most four times the interval you set, whatever a device claims.

**What is and is not collected.** Collected: hostname, OS, optionally the signed-in user name, and (only with the extension installed, only for the domains your team chose and the person allowed) per-minute counts and timings of requests to those domains, network type, SSID, the access point's address and signal, the adapters that are up with their addresses, gateway and DNS timings, VPN on or off, CPU and memory load, the machine's model, processor, memory, disk size and operating system build, and the results of the tests you assigned. Not collected: browsing history, traffic, files, screenshots or keystrokes. The Wi-Fi, gateway and VPN collectors read operating-system tools (`iw`/`nmcli`/`ip` on Linux, `airport`/`networksetup`/`ifconfig` on macOS, `netsh`/PowerShell on Windows).

## Networks

Agents → **Networks** lists every network (autonomous system) that the checks' paths crossed, with how many checks and agents went through it, the loss at its routers and how often loss started there. A network's page shows its loss over time, the checks that crossed it with their failures, and the employee devices that are on it. The ASN in “Where packet loss starts” on a dashboard or incident window links to this page. **Alert when loss starts here** on a network's page alerts when checks lose packets from that network on (see [Alerting](alerting.md)).

<p align="center"><img src="img/networks.png" alt="Networks: every network the checks pass through, with loss and latency at its routers and where loss starts" width="720"></p>

## Checking an agent

**`agent doctor`** checks everything an agent needs and says what to fix. Run it on the machine, with the same settings as the agent:

```sh
docker exec vantageprobe-agent agent doctor        # an agent container
CONTROL_URL=https://vantageprobe.example.com AGENT_TOKEN=syn_... vantageprobe-agent doctor   # a binary
```

It looks at, in order: the settings; the proxy in effect (the `NO_PROXY` rules are applied as the agent applies them); whether the control plane's name resolves and its port connects; whether its certificate is trusted (and, if not, how to trust your own authority); whether it accepts the token or says the agent is disabled; how far the machine's clock is from the control plane's; whether the spool folder is writable and what is waiting in it; and whether `ping`, `mtr`, permission to send ICMP, the browser runtime and `git` are there. Each line is `ok`, `warn` or `FAIL`, with a one-line fix, and the exit status is 1 when anything failed. It makes one authenticated request (a heartbeat) and changes nothing else.

**Clocks and quiet windows.** The control plane sends its time to the millisecond on every answer to an agent, and the agent stamps each result with how far its own clock is off (to within half a request's round trip). The run is stored at its start on the control plane's clock, and never before its job was handed out nor after it could have finished; the offset and how far the start was moved are kept with the run (`extra.clock`). A check that measures loss, jitter or round trips (ping, traceroute, voice and bandwidth, agent-to-agent, UDP, NTP) waits for a browser test running on the same agent to finish before it starts, and a browser test waits for those checks, each for at most `QUIET_WAIT_S` seconds (30; `0` turns it off), because a browser's bursts of CPU and traffic show up as loss and jitter on the path. A result that overlapped a browser test anyway says so in its load stamp, and a failure's explanation names it.

**What the interface shows.** Every heartbeat carries the machine's clock offset, how many results are waiting on its disk and for how long, which tools it has and how long the agent has run. The **Agents** page lists what needs attention on each agent and counts them in its header, and `GET /api/v1/org/agents` returns the same as `health` and `warnings`:

- the clock is 30 seconds or more off the control plane's (5 minutes or more is marked as a problem), because certificates are checked against it (run times are corrected, see below);
- results are piling up on its disk (20 or more, or any for ten minutes), which means it reaches the control plane but cannot get them through;
- a tool is missing *that a check assigned to it needs*: no way to trace for a traceroute check (neither the built-in prober nor `mtr`), no `ping`, no permission to send ICMP (`--cap-add NET_RAW`), no browser runtime for browser checks assigned to the agent or its site;
- it runs an older version than the control plane.

An agent that is off is shown as disabled or offline instead, and nothing is said about its tools. Agents older than this release send no health report; they are still checked for their version.

**Container health.** The agent image declares a `HEALTHCHECK`: it is healthy while the agent has reached the control plane in the last three minutes (the agent touches a file in its spool folder on each accepted heartbeat, and `agent healthcheck` reads its age, so the check asks nothing of the network). `docker ps` and orchestrators show it, and a restart policy that acts on unhealthy containers will use it.

## Releases

A tagged release (`vX.Y.Z`) publishes, with provenance and checksums:

| Artifact | |
|---|---|
| `ghcr.io/vantageprobe/vantageprobe-controlplane`, `…-agent` | Container images for `linux/amd64` and `linux/arm64`, tagged `X.Y.Z`, `X.Y` and `latest` |
| `vantageprobe-agent_<linux\|darwin\|windows>_<amd64\|arm64>` | The agent binary (used as the endpoint agent), `.tar.gz` or `.zip` |
| `terraform-provider-vantageprobe_<version>_<os>_<arch>.zip` | The Terraform provider |
| `vantageprobe-recorder.zip` | The Chrome recorder extension |
| `vantageprobe-app-experience.zip` | The browser extension that measures the apps your team chose, in the person's own browser |
| `vantageprobe-agent_macos_universal.pkg` | macOS installer package (unsigned) |
| `LATEST` | The newest version number, read by the agents' self-update |
| `install-endpoint.sh`, `install-endpoint.ps1` | Endpoint installers and uninstallers |
| `SHA256SUMS` | Checksums of everything above |

Run `vantageprobe-agent --version` to see which release a binary is. The release workflow is [`.github/workflows/release.yml`](../.github/workflows/release.yml); it runs the full test suites on the tag before publishing anything.
