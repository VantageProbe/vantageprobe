package main

import (
	"encoding/json"
	"testing"
	"time"
)

func hopsOf(ip string) []Hop {
	return []Hop{{Hop: 1, IP: &ip}}
}

func TestAPathMeasuredRecentlyIsReusedAndSaysWhenItWasMeasured(t *testing.T) {
	pathMu.Lock()
	pathCache = map[string]cachedPath{}
	pathMu.Unlock()
	calls := 0
	measure := func() ([]Hop, string, *MultiPath) { calls++; return hopsOf("192.0.2.1"), "n", nil }
	t0 := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	if _, _, _, at := pathFor("site|a:443", 5*time.Minute, false, t0, measure); calls != 1 || !at.Equal(t0) {
		t.Fatal("measured the first time")
	}
	if _, _, _, at := pathFor("site|a:443", 5*time.Minute, false, t0.Add(2*time.Minute), measure); calls != 1 || !at.Equal(t0) {
		t.Fatalf("reused within five minutes, and it is the earlier time that is reported: %d %v", calls, at)
	}
	if _, _, _, _ = pathFor("site|a:443", 5*time.Minute, true, t0.Add(3*time.Minute), measure); calls != 2 {
		t.Fatal("a failing run measures afresh")
	}
	if _, _, _, _ = pathFor("site|a:443", 5*time.Minute, false, t0.Add(9*time.Minute), measure); calls != 3 {
		t.Fatal("measured again after the time is up")
	}
	if _, _, _, _ = pathFor("site|b:443", 5*time.Minute, false, t0.Add(9*time.Minute), measure); calls != 4 {
		t.Fatal("each destination has its own")
	}
	// nothing is cached when nothing answered
	empty := 0
	for i := 0; i < 2; i++ {
		pathFor("site|c:443", 5*time.Minute, false, t0, func() ([]Hop, string, *MultiPath) { empty++; return nil, "no answer", nil })
	}
	if empty != 2 {
		t.Fatal("an empty path is tried again, not remembered")
	}
}

func TestTheReuseTimeIsTheChecksToChoose(t *testing.T) {
	if pathReuse(Check{}) != 5*time.Minute {
		t.Fatal("five minutes")
	}
	for in, want := range map[float64]time.Duration{10: time.Minute, 120: 2 * time.Minute, 99999: time.Hour} {
		if got := pathReuse(Check{Config: map[string]any{"network_path_every_s": in}}); got != want {
			t.Errorf("%v: %v", in, got)
		}
	}
}

func TestAProxyIsMeasuredWithoutBeingAskedAndNothingIsAddedWhenThereIsNone(t *testing.T) {
	in := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}}
	// no proxy in effect: no section, nothing to turn on
	if out := withProxyMetrics(Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": "direct"}}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatalf("no proxy, no section: %s", out.Result.Data)
	}
	// turned off even with a proxy
	if out := withProxyMetrics(Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": "http://127.0.0.1:9", "proxy_metrics": false}}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatal("turned off")
	}
	// a proxy and nothing said: measured
	out := withProxyMetrics(Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": "http://127.0.0.1:9", "proxy_probes": float64(3), "proxy_path": false}}, in)
	var d map[string]any
	_ = json.Unmarshal(out.Result.Data, &d)
	p, _ := d["proxy"].(map[string]any)
	if p == nil || p["used"] != true || p["address"] != "127.0.0.1:9" {
		t.Fatalf("a proxy in effect is measured by default: %s", out.Result.Data)
	}
}

func TestTheNetworkPathIsOnUnlessTheAgentIsToldNotTo(t *testing.T) {
	t.Setenv("NETWORK_PATH", "")
	if !pathDefault() {
		t.Fatal("on by default")
	}
	t.Setenv("NETWORK_PATH", "off")
	if pathDefault() {
		t.Fatal("off when the agent says so")
	}
	// off for the agent, but a check that asks by name still gets it
	in := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}}
	if out := startNetworkPath(Check{Type: "http", Target: "https://x.example"})(in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatal("agent-wide off leaves the data alone")
	}
}

func TestThePathIsMeasuredWhileTheCheckRunsAndFoldedIntoItsResult(t *testing.T) {
	bin, _ := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)
	pathMu.Lock()
	pathCache = map[string]cachedPath{}
	pathMu.Unlock()
	c := Check{Type: "http", Target: "https://shop.example.com/", Config: map[string]any{"network_path": true, "proxy": "direct"}}
	finish := startNetworkPath(c)
	out := finish(runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}})
	var d map[string]any
	_ = json.Unmarshal(out.Result.Data, &d)
	if hs, _ := d["hops"].([]any); len(hs) == 0 || d["path_target"] != "shop.example.com" || d["status_code"] != float64(200) {
		t.Fatalf("the hops join the result and the result is kept: %s", out.Result.Data)
	}
	if d["path_measured_at"] != nil {
		t.Fatalf("a path measured for this run does not say it was reused: %v", d["path_measured_at"])
	}
	// the next run, a moment later, reuses it and says when it was measured
	finish2 := startNetworkPath(c)
	pathMu.Lock()
	k := "site|shop.example.com:443"
	cp := pathCache[k]
	cp.at = time.Now().Add(-3 * time.Minute)
	pathCache[k] = cp
	pathMu.Unlock()
	out2 := finish2(runOutput{Result: Result{Status: "passed"}})
	var d2 map[string]any
	_ = json.Unmarshal(out2.Result.Data, &d2)
	if d2["path_measured_at"] == nil {
		t.Fatalf("a reused path says when it was measured: %s", out2.Result.Data)
	}
}
