package main

import (
	"encoding/json"
	"fmt"
	"math"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// How busy the machine running a check was while it ran. A check that measures a slow answer on an
// overloaded agent has measured the agent, not the target; without this the two look the same.
// Every result carries a small "probe" object: the CPU the whole machine used during the run, the
// load average, memory in use, how many checks this agent ran at once, any throttling by a
// container's CPU limit, and a verdict (busy or not) with the reason.

var jobsRunning atomic.Int64

type probeSnap struct {
	at          time.Time
	idle, total float64 // CPU time, in ticks, from /proc/stat
	haveCPU     bool
	throttledUS uint64 // microseconds a container's CPU limit held this agent back (cgroup v2)
	haveThrot   bool
	usageUS     uint64 // CPU time the agent's own container used, in microseconds (cgroup v2)
	haveUsage   bool
}

// limits are the container's own ceilings, when it has any: a CPU quota in cores and a memory limit in bytes.
type limits struct {
	cpus     float64
	memBytes float64
	memUsed  float64
}

func parseLoad1(s string) (float64, bool) {
	f := strings.Fields(s)
	if len(f) == 0 {
		return 0, false
	}
	v, err := strconv.ParseFloat(f[0], 64)
	return v, err == nil
}

// parseMemUsedPct is the share of memory in use that cannot be given back (total minus available).
func parseMemUsedPct(s string) (float64, bool) {
	var total, avail float64
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "MemTotal:":
			total, _ = strconv.ParseFloat(f[1], 64)
		case "MemAvailable:":
			avail, _ = strconv.ParseFloat(f[1], 64)
		}
	}
	if total <= 0 || avail <= 0 || avail > total {
		return 0, false
	}
	return (total - avail) / total * 100, true
}

func parseCPUStat(s, key string) (uint64, bool) {
	for _, l := range strings.Split(s, "\n") {
		if f := strings.Fields(l); len(f) == 2 && f[0] == key {
			n, err := strconv.ParseUint(f[1], 10, 64)
			return n, err == nil
		}
	}
	return 0, false
}

func parseThrottledUS(s string) (uint64, bool) { return parseCPUStat(s, "throttled_usec") }

// parseCPUMax reads a cgroup v2 cpu.max ("quota period", or "max period" for no limit) as a number of cores.
func parseCPUMax(s string) (float64, bool) {
	f := strings.Fields(s)
	if len(f) != 2 || f[0] == "max" {
		return 0, false
	}
	q, err1 := strconv.ParseFloat(f[0], 64)
	p, err2 := strconv.ParseFloat(f[1], 64)
	if err1 != nil || err2 != nil || q <= 0 || p <= 0 {
		return 0, false
	}
	return q / p, true
}

// readLimits returns the container's own CPU quota and memory limit, if it was given any.
func readLimits() limits {
	var l limits
	if runtime.GOOS != "linux" {
		return l
	}
	if c, ok := parseCPUMax(readFile("/sys/fs/cgroup/cpu.max")); ok {
		l.cpus = c
	}
	if m := parseCgroupLimit(readFile("/sys/fs/cgroup/memory.max")); m > 0 {
		l.memBytes = m * 1048576
		if cur, err := strconv.ParseFloat(strings.TrimSpace(readFile("/sys/fs/cgroup/memory.current")), 64); err == nil {
			l.memUsed = cur
		}
	}
	return l
}

func takeProbeSnap() probeSnap {
	p := probeSnap{at: time.Now()}
	if runtime.GOOS != "linux" {
		return p
	}
	p.idle, p.total, p.haveCPU = parseProcStat(readFile("/proc/stat"))
	stat := readFile("/sys/fs/cgroup/cpu.stat")
	p.throttledUS, p.haveThrot = parseThrottledUS(stat)
	p.usageUS, p.haveUsage = parseCPUStat(stat, "usage_usec")
	return p
}

// probeReport says how loaded the agent's machine was between two snapshots. Where the agent runs in a container with a CPU or memory limit,
// that limit is what it can run out of, so the CPU and memory figures are the container's own against its own ceiling ("scope": "container");
// the load average always describes the whole machine, so it is only judged when there is no such limit ("scope": "machine").
func probeReport(before, after probeSnap, jobs int64, cores int, load1 float64, haveLoad bool, memPct float64, haveMem bool, lim limits) map[string]any {
	out := map[string]any{"jobs_running": jobs, "cores": cores}
	var reasons []string
	limited := lim.cpus > 0 || lim.memBytes > 0
	if limited {
		out["scope"] = "container"
	} else {
		out["scope"] = "machine"
	}
	span := after.at.Sub(before.at)
	switch {
	case lim.cpus > 0 && before.haveUsage && after.haveUsage && after.usageUS >= before.usageUS && span > 0:
		used := float64(after.usageUS-before.usageUS) / 1e6 / (span.Seconds() * lim.cpus)
		pct := math.Round(math.Max(0, used)*1000) / 10
		out["cpu_pct"] = pct
		out["cpu_limit_cores"] = math.Round(lim.cpus*100) / 100
		if pct >= 85 {
			reasons = append(reasons, fmt.Sprintf("the container used %.0f%% of its %.2g-core CPU limit", math.Min(pct, 100), lim.cpus))
		}
	case before.haveCPU && after.haveCPU && after.total > before.total:
		busy := 1 - (after.idle-before.idle)/(after.total-before.total)
		pct := math.Round(math.Max(0, math.Min(1, busy))*1000) / 10
		out["cpu_pct"] = pct
		if pct >= 85 {
			reasons = append(reasons, fmt.Sprintf("the machine's CPU was %.0f%% used", pct))
		}
	}
	if haveLoad {
		out["load1"] = math.Round(load1*100) / 100
		if !limited && cores > 0 && load1/float64(cores) >= 2 {
			reasons = append(reasons, fmt.Sprintf("the load average was %.1f on %d core(s)", load1, cores))
		}
	}
	switch {
	case lim.memBytes > 0 && lim.memUsed > 0:
		pct := math.Round(lim.memUsed/lim.memBytes*1000) / 10
		out["mem_used_pct"] = pct
		if pct >= 95 {
			reasons = append(reasons, fmt.Sprintf("the container was using %.0f%% of its memory limit", pct))
		}
	case haveMem:
		out["mem_used_pct"] = math.Round(memPct*10) / 10
		if memPct >= 95 {
			reasons = append(reasons, fmt.Sprintf("memory was %.0f%% used", memPct))
		}
	}
	if before.haveThrot && after.haveThrot && after.throttledUS >= before.throttledUS {
		thr := time.Duration(after.throttledUS-before.throttledUS) * time.Microsecond
		out["throttled_ms"] = thr.Milliseconds()
		if span > 0 && thr.Seconds()/span.Seconds() >= 0.1 {
			reasons = append(reasons, fmt.Sprintf("the container's CPU limit held the agent back for %d ms", thr.Milliseconds()))
		}
	}
	if cores > 0 && jobs > int64(cores)*4 {
		reasons = append(reasons, fmt.Sprintf("%d checks were running at once on %d core(s)", jobs, cores))
	}
	out["busy"] = len(reasons) > 0
	if len(reasons) > 0 {
		out["reason"] = strings.Join(reasons, "; ")
	}
	return out
}

// withProbe adds the "probe" object to a result's data, which is left alone when it is not an object.
func withProbe(data json.RawMessage, probe map[string]any) json.RawMessage {
	if len(probe) == 0 {
		return data
	}
	d := map[string]any{}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &d); err != nil || d == nil {
			return data
		}
	}
	d["probe"] = probe
	return mustJSON(d)
}

// currentProbe describes the machine over the run that started at before.
func currentProbe(before probeSnap) map[string]any {
	after := takeProbeSnap()
	cores := runtime.NumCPU()
	var load1, mem float64
	var haveLoad, haveMem bool
	if runtime.GOOS == "linux" {
		load1, haveLoad = parseLoad1(readFile("/proc/loadavg"))
		mem, haveMem = parseMemUsedPct(readFile("/proc/meminfo"))
	}
	return probeReport(before, after, jobsRunning.Load(), cores, load1, haveLoad, mem, haveMem, readLimits())
}
