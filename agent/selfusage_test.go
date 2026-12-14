package main

import (
	"runtime"
	"runtime/debug"
	"testing"
)

func TestParseVmRSS(t *testing.T) {
	if got := parseVmRSS("Name:\tagent\nVmPeak:\t  900 kB\nVmRSS:\t   20480 kB\n"); got != 20480<<10 {
		t.Fatalf("got %d", got)
	}
	if parseVmRSS("nothing here") != 0 {
		t.Fatal("expected 0")
	}
}

func TestResourceCeiling(t *testing.T) {
	prev := debug.SetMemoryLimit(-1)
	procs := runtime.GOMAXPROCS(0)
	defer func() { debug.SetMemoryLimit(prev); runtime.GOMAXPROCS(procs) }()
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

	c := applyResourceCeiling(env(map[string]string{"AGENT_MEMORY_LIMIT_MB": "200", "AGENT_CPUS": "1"}), 1000)
	if c.MemMB != 200 || c.MemFrom != "AGENT_MEMORY_LIMIT_MB" || debug.SetMemoryLimit(-1) != 200<<20 {
		t.Fatalf("explicit limit: %+v", c)
	}
	if c.Procs != 1 || runtime.GOMAXPROCS(0) != 1 {
		t.Fatalf("cpus: %+v", c)
	}
	c = applyResourceCeiling(env(nil), 1000)
	if c.MemMB != 900 || c.MemFrom != "container" {
		t.Fatalf("container limit: %+v", c)
	}
	debug.SetMemoryLimit(prev)
	if c = applyResourceCeiling(env(nil), 0); c.MemMB != 0 {
		t.Fatalf("no limit expected: %+v", c)
	}
	if c = applyResourceCeiling(env(map[string]string{"AGENT_MEMORY_LIMIT_MB": "4"}), 0); c.MemMB != 0 {
		t.Fatalf("a limit too small to run in is ignored: %+v", c)
	}
}

func TestUsageReport(t *testing.T) {
	var m usageMeter
	first := m.report()
	if _, ok := first["cpu_pct"]; ok {
		t.Fatal("no CPU share before there is an interval")
	}
	x := 0
	for i := 0; i < 5_000_000; i++ {
		x += i % 7
	}
	_ = x
	u := m.report()
	if u["rss_mb"].(float64) <= 0 || u["heap_mb"].(float64) <= 0 || u["goroutines"].(uint64) == 0 {
		t.Fatalf("report: %v", u)
	}
	if runtime.GOOS == "linux" {
		if _, ok := u["cpu_pct"]; !ok {
			t.Fatalf("cpu share missing: %v", u)
		}
		if u["open_files"].(int) <= 0 {
			t.Fatalf("open files: %v", u)
		}
	}
}
