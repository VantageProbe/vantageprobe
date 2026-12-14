# Probe benchmark

Measures how well the agent's path tools (`mtr`, and `ping` for path size) and a native prober do their job, against the kernel's own record of when each packet left and arrived. It needs Linux, root, `ip`, `nft` and `mtr`, and runs inside throwaway network namespaces, so nothing outside them is touched.

This is a separate Go module. The agent's `go test ./...`, `go vet` and lint never see it, and none of it runs unless you start it.

```
./run.sh all          # every section, about five minutes
./run.sh accuracy     # or one of: resources  ecmp  mtu  loss  udp
```

Results are written to `.out/` (not committed).

## What it builds

A five-namespace network: `src`, one router `r1`, two parallel routers `ra` and `rb`, and a target `dst` at `10.9.9.9`. Equal-cost routes split on the flow's ports. The testbed script can set the link size before the target, drop the "fragmentation needed" message, make the first router limit its ICMP replies, or drop a share of the packets reaching the target.

A separate process taps the interface (`AF_PACKET`) and records the kernel's timestamp of every ICMP packet in and out. That record is the ground truth, and it cannot be bent by anything the prober does, garbage collection included.

## What it measures

| Section | Question |
|---|---|
| `accuracy` | How far is the RTT a prober reports from the wire's, idle, under heavy allocation, on one core, and with the CPU saturated? |
| `resources` | CPU, memory and wall time of a trace, as its own process |
| `ecmp` | Are all equal-cost routes found, and at what cost? |
| `mtu` | Is the path size right, announced or not, and how many probes and how long? |
| `udp` | How far are the clock readings of a UDP exchange (what the NTP and UDP checks use) from the wire's, and what would the kernel's stamps change? |
| `loss` | Does the same rule tell a router limiting its replies from real loss, whichever tool made the numbers? |

## Baseline (from the first run of this harness)

One run per condition on a virtual network (round trips of tens of microseconds), 609 probes per row. Treat tails as single observations, and the numbers as relative.

Timestamps taken in userspace (a clock read after a thread wakes) were off by a median of 40 to 70 µs when idle and by up to 29 ms with garbage collection on one core. The kernel's own timestamps (`SO_TIMESTAMPING`, taken as the packet leaves and arrives) were within about 0.5 µs at the median and 36 µs at worst in every condition, with one caveat: the first probe of each burst is stamped about 13 µs late on the way out. Most of the userspace error is a thread waking up, not garbage collection. Garbage-collection pauses were at most 115 µs when idle and 4.2 ms with the CPU saturated.

`mtr` and a native prober cost the same CPU (about 21 and 25 ms per trace) and memory (about 5 MB). What `mtr` costs is time: the agent's default trace takes about 15 s, and one round alone takes 5.7 s. Path size with an announced limit took 9 to 10 `ping` processes and 6 to 7 s; two raw probes do it. Telling real loss from a router limiting its replies is a rule on the numbers, and gave the same verdict on both tools' output.

These numbers come from a lab with no rate limits on the probes. On a real network the pace of probes is set by what routers tolerate, not by how fast the prober can go; see the agent's `TRACE_INTERVAL_MS`.

## UDP and NTP: would kernel stamps help? (measured)

A UDP exchange with a local echo server, 300 probes per condition, the client reading the clock before the send and after the reply (as the NTP and UDP checks do), against the wire and against the kernel's stamps. One run per condition on a virtual network, so tails are single observations.

| | clock readings (µs over the wire) | kernel stamps (µs against the wire) |
|---|---|---|
| idle | median +80, p99 +247, max +983 | median −14, p99 −11 |
| one core, garbage collection | median +56, p99 +154, max +2,778 | median −15, p99 −9 (one outlier −2,315) |
| CPU saturated | median +55, p99 +3,082, max +6,029 | median −13, p99 −3 |

The kernel's figures are tight but sit about 13 µs short of the wire's tap (its send stamp is taken in the driver, after the tap). The clock readings add 55 to 80 µs at the median, and milliseconds when the CPU is saturated.

For NTP the offset is (a − b) / 2, where a is the delay before the send and b the delay after the arrival, so the typical error is 8 to 16 µs, and about 1.5 ms in the saturated tail. Against internet servers (round trips of 10 to 100 ms, server clocks good to about 100 µs at best) and the checks' default ±100 ms offset limit, that is below what the check can tell apart. It matters only for a target on the same LAN, where 55 µs is a third of the round trip. Not built: the gain does not justify the code.

## Follow-ups

- **Measure on real macOS and Windows runners.** Only Linux was run. The portable socket-option code in `portable/` compiles for macOS and Windows without CGo, but whether those systems give kernel timestamps for ICMP, and what permissions raw ICMP needs there, is untested.
- **The endpoint agent on macOS and Windows starts other programs to read the network** (`powershell`, `netsh`, `networksetup`, `system_profiler`, `ipconfig`, `route`, `tracert`). On Linux a collection starts one process and uses about 14 ms of CPU. Starting `powershell` is usually far costlier, which would be the main battery cost, but it has not been measured. Run the endpoint collectors on real runners and count processes, CPU and wakeups per sample before deciding whether native calls are worth it.
