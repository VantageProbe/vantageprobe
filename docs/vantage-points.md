# Vantage points and the map

A check measures from the agents it is assigned to, so *where* the agents are decides what you can learn. An agent in your own data centre says nothing about how your site looks from Singapore. This page covers placing agents around the world, how each one is placed on the **Map**, and how to read the result.

## Running agents in several places

An agent is one container or binary that only calls out to the control plane, so a new vantage point is one small machine in the place you want to measure from, with nothing to open inbound. Use [Agents → Add agent](agents.md) for the command, and give each machine its own name and site:

```sh
curl -fsSo /etc/vantageprobe-agent-seccomp.json https://vantageprobe.example.com/install/agent-seccomp.json
docker run -d --name vantageprobe-agent --restart unless-stopped --init --shm-size 1g --network host \
  --cap-drop ALL --cap-add NET_RAW --security-opt seccomp=/etc/vantageprobe-agent-seccomp.json \
  -e CONTROL_URL=https://vantageprobe.example.com -e AGENT_TOKEN=syn_... -e AGENT_NAME=frankfurt-1 -e AGENT_SITE=frankfurt \
  -v vantageprobe-spool:/spool ghcr.io/vantageprobe/vantageprobe-agent:latest
```

For machines created from a template, the same command goes in the startup script. As a starting point for a cloud VM that supports cloud-init (adapt the package and the token handling to your provider and to how you keep secrets):

```yaml
#cloud-config
package_update: true
packages: [docker.io]
runcmd:
  - curl -fsSo /etc/vantageprobe-agent-seccomp.json https://vantageprobe.example.com/install/agent-seccomp.json
  - docker run -d --name vantageprobe-agent --restart unless-stopped --init --shm-size 1g --network host --cap-drop ALL --cap-add NET_RAW --security-opt seccomp=/etc/vantageprobe-agent-seccomp.json -e CONTROL_URL=https://vantageprobe.example.com -e AGENT_TOKEN=syn_... -e AGENT_SITE=frankfurt -v vantageprobe-spool:/spool ghcr.io/vantageprobe/vantageprobe-agent:latest
```

Where to put them: where your users are, and where your dependencies are. A small machine in each region you serve (not one per check) is enough, because the same agent runs every check assigned to it. Two or three places in different parts of the world already tell a local problem from a global one, and an alert rule can then require that **several locations** see the failure before it fires.

## How an agent is placed

Each agent has a **location**, shown on the Agents page and on the Map. It comes from, in order of precedence:

1. **A place set manually.** When you add an agent (*Where is it?*), or later with *Set location* on the Agents page: one **Location** field that takes a city (about 200 are known, typed in any case or without accents, with a country after it if you like) or coordinates (`50.11, 8.68`, or `33.87 S 151.21 E`). The coordinates a city stands for appear under the field as you choose it. A place given as coordinates is named after the agent's site, so there is no name to type. It is kept until you choose *Use what the agent reports*.
2. **Coordinates the agent declares.** For machines that are not in a cloud region (an office, a data centre, a home lab): `AGENT_LOCATION="Berlin"` (a city, resolved by the control plane) or `AGENT_LOCATION="52.52,13.40"` on the agent. `AGENT_LOCATION_LABEL="Berlin office"` is optional and only renames the place on the map.
3. **The cloud region it runs in.** On AWS, Google Cloud, Azure, DigitalOcean and Hetzner the agent asks the provider's instance metadata service where it is, once at start, and reports the provider and region. The control plane places it in that region's city. Nothing about the machine other than the provider, region and zone is read.

**On-premises agents** (an office, a data centre, a home lab) are not in a cloud region, so they have no place until you give them one: choose it when you add the agent, set it on the Agents page, or put `AGENT_LOCATION` on the agent. They then appear on the Map like any other, with the same online and per-check states.

Off the cloud nothing answers, the question gives up in under a second, and the agent says nothing. Settings on the agent:

| Variable | Default | |
|---|---|---|
| `AGENT_DETECT_CLOUD` | `true` | Set `false` to skip asking the metadata service |
| `AGENT_PROVIDER`, `AGENT_REGION` | detected | Say where it runs when it cannot ask (a provider from the list above, and its region name) |
| `AGENT_LOCATION`, `AGENT_LOCATION_LABEL` | | Where it is: a city (`Berlin`) or coordinates (`latitude,longitude`); the label optionally renames it on the map |
| `CLOUD_METADATA_URL` | `http://169.254.169.254` | Where the metadata service is, for providers or setups that differ |

Two things to know on a cloud VM. Run the agent with `--network host`, or on AWS raise the instance's metadata hop limit to 2: by default a container on the bridge network cannot reach the metadata service there, and the agent then simply reports no region. And a region the catalog does not know yet is recorded but not placed; set its location manually.

## The Map

<p align="center"><img src="img/map.png" alt="The map: each place named and coloured by its health, with the list of places beside it" width="720"></p>

**Map** shows every place where an agent runs, opened zoomed to fit them, with each place named on the map. Agents in the same place share one marker with a count. By default it shows the health of each place: green when its agents are online and their checks pass, amber when one of its agents has checks failing (the list says which), red when an agent there is offline, grey when disabled. Pick a check and it shows what each place *last saw of that check* instead: passing with its time, failing, or no result yet.

Beside the map, **Places** lists every place with the worst first, each with its agents, provider and region and what they last reported. Hover a marker for the same detail; click a place in the list and the map moves to it. Drag to move, double-click or the + button to zoom, and the round arrow brings back the view of all agents. Agents without a location are listed below the map with a link to place them. The page keeps itself up to date while it is open.

Use it to see at a glance whether a problem is one place or all of them, which is the same question an incident answers in words (see [Incidents](checks.md#incidents-and-the-likely-upstream-network)).
