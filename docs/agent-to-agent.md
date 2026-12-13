# Agent to agent

A check normally measures from an agent to a service. An **agent-to-agent** check measures the network *between your own agents*: your sites, data centres, cloud regions and offices. Every agent the check runs on tests the path to each of the others, and the **Mesh** page shows the result as a grid, with round trip, packet loss in each direction, and what to open in a firewall when a path does not answer.

It needs no extra license and no agent beyond the ones you already run.

## Set it up

1. **Let agents be measured.** On each agent that should be a destination, start the echo responder:

   ```sh
   docker run -d --name vantageprobe-agent ... --network host \
     -e AGENT_ECHO_LISTEN=:7070 -e AGENT_ECHO_ADDRESS=10.30.0.5 ...
   ```

   With `--network host` the port is open on the host. Without it, publish it for both protocols: `-p 7070:7070/tcp -p 7070:7070/udp`. `AGENT_ECHO_ADDRESS` is optional and says which address the *other agents* should use (see below).
2. **Create the check.** *New check*, type **Agent mesh**. Choose whether to test every other agent that is listening (new agents join automatically) or only the agents you pick, and where it runs like any check. There is no target to enter.
3. **Open the Mesh page.** Each agent that runs the check appears as a row, each agent being measured as a column.

You do not copy addresses or keys. When an agent leases the check, the control plane gives it the list of agents to test, each with its address and port, and a key that belongs to your team. Agents receive that key in their heartbeat reply, and a responder accepts only that key (and `AGENT_ECHO_KEY`, if you set one), so it cannot be used by anyone else as a reflector. A responder with no key at all, which is how it started before a key arrives, answers nobody; `AGENT_ECHO_OPEN=true` makes it answer anyone, which you should only do on a closed network.

## What is measured

Per path, each run sends a stream of small UDP packets and counts what comes back:

- **Round trip**: average, minimum and maximum, and **jitter**.
- **Loss in each direction.** The responder counts the packets that reach it and says so in its replies, so the agent can tell loss on the way there from loss on the way back. A path that loses 8% only on the return leg looks very different from one that loses it on the way out: a firewall rule or a congested link usually affects one direction. The split is an estimate, since it rests on the count the responder last reported, and it needs a responder of this version or newer: an older one still gives the round-trip loss, without the split.
- **Throughput** (optional): a few seconds of TCP traffic each way per path. It is off by default because it is real traffic; keep the interval long when it is on.

A path is **ok**, **over a limit** (it answers, but loss, round trip, jitter or throughput passed the limit you set; the default loss limit is 5%), or **unreachable**. The check fails when any path fails, with a sentence naming them, so ordinary alert rules apply. The worst loss is recorded as the run's packet loss, so a *destination loss over* rule watches it.

## The mesh on the map

The Mesh page has a **Map** view next to the matrix. Each agent with a location (see [Vantage points](vantage-points.md)) is a marker on the world map, and a curved line joins every pair that is measured. The colour of a line is the state of the path (fine, over a limit, no answer) and its strength follows the round trip time or the loss, whichever is chosen. **Pairs** draws one line per pair using the worse of the two directions; **Each direction** draws two lines per pair, so a path that loses packets only on the way back can be seen. Long lines carry their figures; for short ones, hover the line. Zoom with the buttons or Ctrl/Cmd and the wheel, drag to move, and use reset to return to the fitted view. Agents without a location are listed under the map and stay in the matrix.

<p align="center"><img src="img/mesh.png" alt="The mesh matrix: round trip between every pair of agents, with a blocked path and a lossy one" width="720"></p>

## Firewalls

A destination agent has to accept connections from the agents that measure it. The most common reason a path does not answer is a rule that is missing, so an unreachable path is explained instead of just failing. After a packet stream gets no reply, the agent tries a TCP connection to the same port, which separates three cases:

| Shown as | What happened | What to do |
|---|---|---|
| **blocked** | Neither UDP nor TCP gets any answer | A firewall is dropping it, or the address is not reachable from that agent. Allow UDP **and** TCP on the port into the destination, or fix the address |
| **closed** | The machine answers, and refuses the connection | The responder is not running there, or runs on another port. Set `AGENT_ECHO_LISTEN` |
| **UDP** | TCP connects, UDP gets no reply | UDP is blocked on the way, or the responder was started with a key the others do not have |

The Mesh page ends with a **firewall table**: for each agent being measured, the port to open, the addresses to allow it from (the ones this server sees each agent connect from), and whether it is reachable now or blocked from which agents. It also lists agents that are online but not listening, with the setting to turn on.

Which address other agents use for a destination is, by default, the address this server sees the agent connect from. That is right for agents with public addresses, and wrong behind NAT, where it is the NAT's address. Set `AGENT_ECHO_ADDRESS` on the agent to a private address or a name that the others can reach. Agents using a private address must be able to route to each other (a VPN, a peering, or one network), and the same holds for firewall sources: if an agent reaches the others from a different address than the one this server sees, allow that one.

## How it scales

Every agent tests every other, so the paths grow with the square of the agents: 20 agents are 380 paths. An agent tests four peers at a time, and each path takes a couple of seconds (50 packets by default), so a mesh of 20 takes about ten seconds per agent per run. Keep the interval at a minute or more, use **only the agents I pick** for the paths that matter in a large fleet (for example one agent per site), and leave throughput off or give it a long interval of its own. Peers that have not been seen for ten minutes are left out, and agents that are off are not tested.

## Settings

| Variable (on the agent) | Default | |
|---|---|---|
| `AGENT_ECHO_LISTEN` | off | Address and port the responder listens on (UDP and TCP), such as `:7070` |
| `AGENT_ECHO_ADDRESS` | the address the server sees | The address other agents should use to reach it |
| `AGENT_ECHO_KEY` | none | An additional key the responder accepts, for manual `perf` checks |
| `AGENT_ECHO_OPEN` | `false` | `true`: answer anyone, even without a key |

Per check: how many packets, the gap between them, and limits on loss, round trip, jitter and throughput. A path's detail is in the cell's tooltip on the Mesh page.

## Delay each way

Two machines' clocks differ by an unknown amount, so the one-way delay itself cannot be measured without synchronised clocks, and VantageProbe does not pretend to. What it reports per path:

- **About N ms each way**: half the fastest round trip. This is the one-way delay only if both directions take the same time.
- **Spread there / back**: when the other agent is current, it stamps the time it received each packet, and the difference between the slowest and fastest delay in each direction is shown. The clock offset cancels in that difference, so it is real: a path whose spread is large only on the way back is queueing on the way back.

An older responder does not stamp its packets; its paths show the round trip and the estimate only.
