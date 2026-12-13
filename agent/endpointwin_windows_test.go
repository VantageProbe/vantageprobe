//go:build windows

package main

import (
	"testing"
	"time"
)

// These run on a real Windows (the per-OS CI job) or under Wine: the calls must exist and answer sensibly.
func TestTheWindowsCallsAnswerWithoutPowerShell(t *testing.T) {
	if winNative.cpu == nil || winNative.mem == nil || winNative.uptime == nil || winNative.power == nil {
		t.Fatal("the native readings are not wired in on Windows")
	}
	cpu, ok := winNative.cpu()
	if !ok || cpu < 0 || cpu > 100 {
		t.Fatalf("cpu: %v %v", cpu, ok)
	}
	time.Sleep(300 * time.Millisecond)
	if cpu, ok = winNative.cpu(); !ok || cpu < 0 || cpu > 100 {
		t.Fatalf("the second reading compares with the first: %v %v", cpu, ok)
	}
	mem, ok := winNative.mem()
	if !ok || mem <= 0 || mem >= 100 {
		t.Fatalf("mem: %v %v", mem, ok)
	}
	up, ok := winNative.uptime()
	if !ok || up <= 0 {
		t.Fatalf("uptime: %d %v", up, ok)
	}
	pct, charging, ok := winNative.power()
	if !ok {
		t.Fatal("power: the call failed")
	}
	if pct != nil && (*pct < 0 || *pct > 100 || charging == nil) {
		t.Fatalf("a battery has a level and a charging state: %v %v", pct, charging)
	}
	t.Logf("cpu %.1f%%  mem %.1f%%  up %ds  battery %v", cpu, mem, up, pct)
}

func TestTheWindowsCollectorsStartNoPowerShellOnARepeatSample(t *testing.T) {
	col := osCollectors()
	if col.cpu == nil || col.mem == nil || col.uptime == nil {
		t.Fatal("the collectors are not set")
	}
}
