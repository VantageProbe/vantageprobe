package main

import (
	"encoding/json"
	"testing"
	"time"
)

func TestProbeReportBusyAndIdle(t *testing.T) {
	t0 := time.Now()
	before := probeSnap{at: t0, idle: 1000, total: 2000, haveCPU: true, throttledUS: 0, haveThrot: true}
	idle := probeSnap{at: t0.Add(time.Second), idle: 1090, total: 2100, haveCPU: true, throttledUS: 0, haveThrot: true}
	r := probeReport(before, idle, 1, 4, 0.3, true, 40, true, limits{})
	if r["busy"].(bool) || r["cpu_pct"].(float64) != 10 {
		t.Fatalf("idle machine reported as %v", r)
	}
	hot := probeSnap{at: t0.Add(time.Second), idle: 1005, total: 2100, haveCPU: true, throttledUS: 300000, haveThrot: true}
	r = probeReport(before, hot, 1, 4, 9, true, 97, true, limits{})
	if !r["busy"].(bool) || r["cpu_pct"].(float64) != 95 {
		t.Fatalf("busy machine reported as %v", r)
	}
	reason := r["reason"].(string)
	for _, w := range []string{"CPU was 95%", "load average", "memory", "CPU limit"} {
		if !contains(reason, w) {
			t.Errorf("reason %q lacks %q", reason, w)
		}
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestProbeParsers(t *testing.T) {
	if v, ok := parseLoad1("0.52 0.40 0.30 1/200 99"); !ok || v != 0.52 {
		t.Error("load")
	}
	if p, ok := parseMemUsedPct("MemTotal: 1000 kB\nMemAvailable: 250 kB\n"); !ok || p != 75 {
		t.Error("mem", p)
	}
	if n, ok := parseThrottledUS("usage_usec 5\nthrottled_usec 1200\n"); !ok || n != 1200 {
		t.Error("throttle")
	}
	if _, ok := parseLoad1(""); ok {
		t.Error("empty")
	}
}

func TestWithProbe(t *testing.T) {
	out := withProbe(json.RawMessage(`{"a":1}`), map[string]any{"busy": false})
	var m map[string]any
	if json.Unmarshal(out, &m) != nil || m["a"].(float64) != 1 || m["probe"] == nil {
		t.Fatalf("got %s", out)
	}
	if string(withProbe(json.RawMessage(`[1]`), map[string]any{"x": 1})) != `[1]` {
		t.Error("array data must be left alone")
	}
	if len(withProbe(nil, map[string]any{"x": 1})) == 0 {
		t.Error("nil data gets an object")
	}
}

func TestProbeInAContainerWithALimit(t *testing.T) {
	t0 := time.Now()
	before := probeSnap{at: t0, usageUS: 0, haveUsage: true, idle: 1000, total: 2000, haveCPU: true}
	// the whole machine is idle, but the container used 0.9 of its single core for the second
	after := probeSnap{at: t0.Add(time.Second), usageUS: 900000, haveUsage: true, idle: 1990, total: 2000, haveCPU: true}
	lim := limits{cpus: 1, memBytes: 1 << 30, memUsed: 0.97 * (1 << 30)}
	r := probeReport(before, after, 1, 16, 12, true, 10, true, lim)
	if r["scope"] != "container" || !r["busy"].(bool) {
		t.Fatalf("a container at its limit must be busy though the machine is idle: %v", r)
	}
	if r["cpu_pct"].(float64) != 90 || r["cpu_limit_cores"].(float64) != 1 {
		t.Fatalf("cpu is the container's against its own limit: %v", r)
	}
	if r["mem_used_pct"].(float64) != 97 {
		t.Fatalf("memory is the container's against its own limit: %v", r)
	}
	if contains(r["reason"].(string), "load average") {
		t.Fatalf("the machine's load average says nothing about a limited container: %v", r)
	}
	// no limit: the machine's own numbers, and the load average counts
	r = probeReport(before, after, 1, 4, 9, true, 10, true, limits{})
	if r["scope"] != "machine" || !contains(r["reason"].(string), "load average") {
		t.Fatalf("unlimited: %v", r)
	}
}

func TestParseCPUMax(t *testing.T) {
	if c, ok := parseCPUMax("150000 100000\n"); !ok || c != 1.5 {
		t.Error("quota", c, ok)
	}
	if _, ok := parseCPUMax("max 100000"); ok {
		t.Error("no limit")
	}
	if _, ok := parseCPUMax(""); ok {
		t.Error("empty")
	}
}
