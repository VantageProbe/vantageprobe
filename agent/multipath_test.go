package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func ip(s string) *string { return &s }

func hopAt(n int, addr string, loss, avg float64) Hop {
	h := Hop{Hop: n, LossPct: loss, Sent: 4, AvgMs: avg}
	if addr != "" {
		h.IP = ip(addr)
	}
	return h
}

func TestMergeFlowsFindsTheRoutersAtEachHop(t *testing.T) {
	a := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "10.1.0.1", 0, 5), hopAt(3, "203.0.113.9", 0, 9)}
	b := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "10.1.0.2", 0, 6), hopAt(3, "203.0.113.9", 0, 10)}
	c := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "10.1.0.2", 0, 8), hopAt(3, "203.0.113.9", 0, 11)}
	hops, mp := mergeFlows(a, [][]Hop{b, c})
	if hops[0].Alts != nil || hops[2].Alts != nil {
		t.Fatalf("a hop every flow agreed on has no alternatives: %+v %+v", hops[0].Alts, hops[2].Alts)
	}
	alts := hops[1].Alts
	if len(alts) != 2 || *hops[1].IP != "10.1.0.1" {
		t.Fatalf("alts: %+v", alts)
	}
	if alts[0].IP != "10.1.0.2" || alts[0].Flows != 2 || alts[0].AvgMs != 7 || alts[1].IP != "10.1.0.1" || alts[1].Flows != 1 {
		t.Fatalf("most used router first, with averages: %+v", alts)
	}
	if mp.Flows != 3 || !mp.Diverged || len(mp.Paths) != 2 || mp.Paths[0].Flows != 2 || mp.Broken != 0 {
		t.Fatalf("paths: %+v", mp)
	}
}

func TestMergeFlowsIgnoresASilentRouterAndSinglePaths(t *testing.T) {
	a := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "10.1.0.1", 0, 5), hopAt(3, "203.0.113.9", 0, 9)}
	b := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "", 100, 0), hopAt(3, "203.0.113.9", 0, 9)}
	hops, mp := mergeFlows(a, [][]Hop{b})
	if mp.Diverged || len(mp.Paths) != 1 || mp.Paths[0].Flows != 2 || hops[1].Alts != nil {
		t.Fatalf("a router that answers on some flows only is not a second route: %+v", mp)
	}
	if _, one := mergeFlows(a, nil); one.Diverged || one.Flows != 1 {
		t.Fatalf("one flow: %+v", one)
	}
}

func TestMergeFlowsFlagsAFlowThatDoesNotArrive(t *testing.T) {
	good := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "10.1.0.1", 0, 5), hopAt(3, "203.0.113.9", 0, 9)}
	bad := []Hop{hopAt(1, "10.0.0.1", 0, 1), hopAt(2, "10.1.0.2", 0, 5), hopAt(3, "", 100, 0)}
	_, mp := mergeFlows(good, [][]Hop{good, bad, bad})
	if mp.Broken != 2 || !mp.Diverged {
		t.Fatalf("two of four flows do not arrive: %+v", mp)
	}
	var lost *FlowPath
	for i := range mp.Paths {
		if !mp.Paths[i].Reached {
			lost = &mp.Paths[i]
		}
	}
	if lost == nil || lost.Flows != 2 || *lost.IPs[1] != "10.1.0.2" || lost.IPs[2] != nil {
		t.Fatalf("the route that fails: %+v", lost)
	}
	if _, all := mergeFlows(bad, [][]Hop{bad}); all.Broken != 0 {
		t.Fatalf("when no flow arrives nothing is a branch problem: %+v", all)
	}
}

// A router that picks the next hop from the source port: ports are spread over three routes, one of
// which drops everything past it.
const flowRouter = `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -L) L="$2"; shift;; esac; shift; done
case $((L % 3)) in
 0) R=10.1.0.1; D=203.0.113.9; DL=0;;
 1) R=10.1.0.2; D=203.0.113.9; DL=0;;
 2) R=10.1.0.3; D=???; DL=100;;
esac
cat <<EOF
{"report":{"hubs":[
 {"count":1,"host":"10.0.0.1","Loss%":0.0,"Snt":4,"Last":1,"Avg":1,"Best":1,"Wrst":1,"StDev":0},
 {"count":2,"host":"$R","Loss%":0.0,"Snt":4,"Last":5,"Avg":5,"Best":5,"Wrst":5,"StDev":0},
 {"count":3,"host":"$D","Loss%":$DL.0,"Snt":4,"Last":9,"Avg":9,"Best":9,"Wrst":9,"StDev":0}]}}
EOF
`

func TestRunTracerouteProbesSeveralFlows(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "mtr")
	if err := os.WriteFile(bin, []byte(flowRouter), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MTR_BIN", bin)

	out := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "app.example", Config: map[string]any{"protocol": "tcp", "port": float64(443), "flows": float64(6)}})
	if out.Result.Status != "passed" {
		t.Fatalf("result: %+v", out.Result)
	}
	var data struct {
		Hops      []Hop      `json:"hops"`
		Multipath *MultiPath `json:"multipath"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil || data.Multipath == nil {
		t.Fatalf("data: %s (%v)", out.Result.Data, err)
	}
	mp := data.Multipath
	if mp.Flows != 6 || len(mp.Paths) != 3 || !mp.Diverged || mp.Broken != 2 {
		t.Fatalf("six flows over three routes, one of which fails: %+v", mp)
	}
	for _, p := range mp.Paths {
		if p.Flows != 2 {
			t.Fatalf("flows are spread evenly by the source port: %+v", mp.Paths)
		}
	}
	if got := len(data.Hops[1].Alts); got != 3 {
		t.Fatalf("hop 2 is answered by three routers: %+v", data.Hops[1])
	}
	if strings.Contains(string(out.Result.Data), `"alts":null`) {
		t.Fatalf("hops without alternatives leave the field out: %s", out.Result.Data)
	}
}

func TestFlowsNeedAProtocolWithPorts(t *testing.T) {
	t.Setenv("MTR_BIN", "/nonexistent")
	out := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "x.example", Config: map[string]any{"flows": float64(4)}})
	if out.Result.Status == "passed" || !strings.Contains(out.Result.Error, "tcp or udp") {
		t.Fatalf("icmp with several flows is refused with a reason: %+v", out.Result)
	}
	// one flow, or a value out of range, is the ordinary single trace
	bin, _ := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)
	for _, f := range []float64{0, 1, 99} {
		o := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "8.8.8.8", Config: map[string]any{"flows": f}})
		if o.Result.Status != "passed" || strings.Contains(string(o.Result.Data), "multipath") {
			t.Fatalf("flows=%v: %+v", f, o.Result)
		}
	}
}

func TestDefaultFlowsFollowTheProtocol(t *testing.T) {
	for proto, want := range map[string]int{"tcp": 3, "udp": 3, "icmp": 1, "": 1} {
		if got := defaultFlows(proto); got != want {
			t.Errorf("defaultFlows(%q) = %d, want %d", proto, got, want)
		}
	}
}

func TestATCPTracerouteProbesThreeFlowsWhenNotToldHowMany(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "mtr")
	if err := os.WriteFile(bin, []byte(flowRouter), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MTR_BIN", bin)
	out := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "app.example", Config: map[string]any{"protocol": "tcp", "port": float64(443)}})
	var data struct {
		Multipath *MultiPath `json:"multipath"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil || data.Multipath == nil || data.Multipath.Flows != 3 {
		t.Fatalf("three flows by default over tcp: %s (%v)", out.Result.Data, err)
	}
	// icmp cannot vary the route, so it stays one trace
	out = runTraceroute(context.Background(), Check{Type: "traceroute", Target: "app.example"})
	if strings.Contains(string(out.Result.Data), "multipath") {
		t.Fatalf("icmp is one flow: %s", out.Result.Data)
	}
	// and a number the check gives is kept
	out = runTraceroute(context.Background(), Check{Type: "traceroute", Target: "app.example", Config: map[string]any{"protocol": "udp", "flows": float64(1)}})
	if strings.Contains(string(out.Result.Data), "multipath") {
		t.Fatalf("flows=1 is respected: %s", out.Result.Data)
	}
}

func TestThePathBesideACheckCarriesTheRoutesItFound(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "mtr")
	if err := os.WriteFile(bin, []byte(flowRouter), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MTR_BIN", bin)
	pathMu.Lock()
	pathCache = map[string]cachedPath{}
	pathMu.Unlock()
	c := Check{Type: "http", Target: "https://app.example/", Config: map[string]any{"network_path": true, "proxy": "direct"}}
	out := startNetworkPath(c)(runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}})
	var data struct {
		Hops      []Hop      `json:"hops"`
		Multipath *MultiPath `json:"multipath"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil || data.Multipath == nil || data.Multipath.Flows != 3 || len(data.Hops) == 0 {
		t.Fatalf("a web check's path shows its routes: %s (%v)", out.Result.Data, err)
	}
	// the next run reuses the measurement, routes included
	out = startNetworkPath(c)(runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{})}})
	if !strings.Contains(string(out.Result.Data), `"multipath"`) {
		t.Fatalf("a reused path keeps its routes: %s", out.Result.Data)
	}
}

func TestThePathDrawnIsTheFlowThatGotTheMostRoutersToAnswer(t *testing.T) {
	ip := func(s string) *string { return &s }
	broken := []Hop{{Hop: 1, IP: ip("10.0.0.1")}, {Hop: 2, IP: ip("10.1.0.3")}, {Hop: 3}}
	whole := []Hop{{Hop: 1, IP: ip("10.0.0.1")}, {Hop: 2, IP: ip("10.1.0.1")}, {Hop: 3, IP: ip("203.0.113.9")}}
	other := []Hop{{Hop: 1, IP: ip("10.0.0.1")}, {Hop: 2, IP: ip("10.1.0.2")}, {Hop: 3, IP: ip("203.0.113.9")}}
	if got := primaryFlow([][]Hop{broken, whole, other}, make([]error, 3)); got != 1 {
		t.Fatalf("the first flow took a broken branch, the second is the whole path: %d", got)
	}
	if got := primaryFlow([][]Hop{whole, other}, make([]error, 2)); got != 0 {
		t.Fatalf("equal flows: the first one: %d", got)
	}
	if got := primaryFlow([][]Hop{nil, whole}, []error{errors.New("x"), nil}); got != 1 {
		t.Fatalf("a flow that failed is never the path: %d", got)
	}
	if got := primaryFlow([][]Hop{nil}, []error{errors.New("x")}); got != -1 {
		t.Fatalf("no flow, no path: %d", got)
	}
}
