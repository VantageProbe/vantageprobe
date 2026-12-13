package main

// The agent's own footprint: the ceiling it keeps itself under, and what it actually uses, measured by
// the agent and reported with every heartbeat so anyone can see the cost of running it.

import (
	"os"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strconv"
	"strings"
	"sync"
	"time"
)

// resourceCeiling is what the agent limited itself to at start, and why.
type resourceCeiling struct {
	MemMB   int    // the Go runtime's soft memory limit, 0 for none
	MemFrom string // "GOMEMLIMIT", "AGENT_MEMORY_LIMIT_MB" or "container" (90% of its memory limit)
	Procs   int    // threads running Go code at once (GOMAXPROCS, which follows a container's CPU limit)
}

var ceiling resourceCeiling

// applyResourceCeiling sets the soft memory limit and the CPU count once, at start. The memory limit is soft:
// the garbage collector works harder as the agent nears it instead of the kernel killing the process. Browsers and
// external tools the agent starts are separate processes and are not covered by it.
func applyResourceCeiling(getenv func(string) string, cgroupMemMB int) resourceCeiling {
	c := resourceCeiling{}
	if n, err := strconv.Atoi(strings.TrimSpace(getenv("AGENT_CPUS"))); err == nil && n > 0 {
		runtime.GOMAXPROCS(n)
	}
	c.Procs = runtime.GOMAXPROCS(0)
	switch {
	case getenv("GOMEMLIMIT") != "":
		// the runtime already applied it; read it back
		if l := debug.SetMemoryLimit(-1); l > 0 && l < 1<<50 {
			c.MemMB, c.MemFrom = int(l>>20), "GOMEMLIMIT"
		}
	case getenv("AGENT_MEMORY_LIMIT_MB") != "":
		if n, err := strconv.Atoi(strings.TrimSpace(getenv("AGENT_MEMORY_LIMIT_MB"))); err == nil && n >= 32 {
			debug.SetMemoryLimit(int64(n) << 20)
			c.MemMB, c.MemFrom = n, "AGENT_MEMORY_LIMIT_MB"
		}
	case cgroupMemMB > 0:
		n := cgroupMemMB * 9 / 10
		debug.SetMemoryLimit(int64(n) << 20)
		c.MemMB, c.MemFrom = n, "container"
	}
	return c
}

// usageMeter turns cumulative CPU time into a share of one core between two heartbeats.
type usageMeter struct {
	mu      sync.Mutex
	lastCPU time.Duration
	lastAt  time.Time
}

var selfMeter usageMeter

var usageSamples = []metrics.Sample{
	{Name: "/memory/classes/total:bytes"},
	{Name: "/memory/classes/heap/objects:bytes"},
	{Name: "/sched/goroutines:goroutines"},
}

// report measures the agent now. rss_mb is the memory the operating system gives the process (Linux), or else
// what the Go runtime holds; cpu_pct is the share of one core used since the last report.
func (m *usageMeter) report() map[string]any {
	metrics.Read(usageSamples)
	u := map[string]any{
		"heap_mb":    round1(float64(usageSamples[1].Value.Uint64()) / (1 << 20)),
		"goroutines": usageSamples[2].Value.Uint64(),
		"procs":      ceiling.Procs,
	}
	if rss := rssBytes(); rss > 0 {
		u["rss_mb"] = round1(float64(rss) / (1 << 20))
	} else {
		u["rss_mb"] = round1(float64(usageSamples[0].Value.Uint64()) / (1 << 20))
	}
	if ceiling.MemMB > 0 {
		u["mem_limit_mb"], u["mem_limit_from"] = ceiling.MemMB, ceiling.MemFrom
	}
	if n := openFiles(); n >= 0 {
		u["open_files"] = n
	}
	cpu, ok := processCPU()
	now := time.Now()
	m.mu.Lock()
	if ok && !m.lastAt.IsZero() && now.After(m.lastAt) {
		u["cpu_pct"] = round1(100 * float64(cpu-m.lastCPU) / float64(now.Sub(m.lastAt)))
	}
	if ok {
		m.lastCPU, m.lastAt = cpu, now
	}
	m.mu.Unlock()
	if ok {
		u["cpu_s"] = round1(cpu.Seconds())
	}
	return u
}

// rssBytes is the resident memory from /proc (Linux); 0 elsewhere.
func rssBytes() int64 {
	return parseVmRSS(readFile("/proc/self/status"))
}

func parseVmRSS(status string) int64 {
	for _, l := range strings.Split(status, "\n") {
		if f := strings.Fields(l); len(f) >= 2 && f[0] == "VmRSS:" {
			if kb, err := strconv.ParseInt(f[1], 10, 64); err == nil {
				return kb << 10
			}
		}
	}
	return 0
}

// openFiles counts the process's open descriptors (Linux); -1 elsewhere.
func openFiles() int {
	ents, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return -1
	}
	return len(ents)
}
