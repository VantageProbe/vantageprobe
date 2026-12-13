package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const linuxTrace = `traceroute to 93.184.216.34 (93.184.216.34), 20 hops max, 60 byte packets
 1  192.168.1.1  1.234 ms  1.100 ms
 2  * *
 3  10.0.0.1  5.1 ms 10.0.0.2  6.2 ms
 4  203.0.113.9  9.0 ms  9.4 ms
 5  93.184.216.34  12.3 ms !H  12.1 ms
`

const macTrace = `traceroute to example.com (93.184.216.34), 20 hops max, 52 byte packets
 1  172.30.0.1  2.188 ms  1.903 ms
 2  10.8.0.1  27.5 ms  26.9 ms
 3  * 198.51.100.7  31.2 ms
`

const windowsTrace = `
Tracing route to example.com [93.184.216.34]
over a maximum of 20 hops:

  1    <1 ms    <1 ms    <1 ms  192.168.1.1
  2     *        *        *     Request timed out.
  3    12 ms    11 ms    13 ms  10.0.0.1
  4    35 ms    36 ms    34 ms  93.184.216.34

Trace complete.
`

func TestParseLinuxTraceroute(t *testing.T) {
	h := parseSystemTrace(linuxTrace)
	if len(h) != 5 {
		t.Fatalf("%d hops: %+v", len(h), h)
	}
	if h[0].IP == nil || *h[0].IP != "192.168.1.1" || h[0].Sent != 2 || h[0].LossPct != 0 || h[0].AvgMs != 1.2 || h[0].BestMs != 1.1 || h[0].WorstMs != 1.234 {
		t.Fatalf("hop 1: %+v", h[0])
	}
	if h[1].IP != nil || h[1].LossPct != 100 || h[1].Sent != 2 {
		t.Fatalf("a hop that did not answer is all loss: %+v", h[1])
	}
	if h[2].IP == nil || *h[2].IP != "10.0.0.1" {
		t.Fatalf("a load-balanced hop keeps the first router: %+v", h[2])
	}
	if h[4].IP == nil || *h[4].IP != "93.184.216.34" || h[4].Sent != 2 {
		t.Fatalf("an annotation such as !H is not a probe: %+v", h[4])
	}
	if h[0].JitterMs <= 0 || h[0].StdevMs <= 0 {
		t.Fatalf("jitter and spread from two probes: %+v", h[0])
	}
}

func TestParseMacTraceroute(t *testing.T) {
	h := parseSystemTrace(macTrace)
	if len(h) != 3 {
		t.Fatalf("%+v", h)
	}
	if h[2].IP == nil || *h[2].IP != "198.51.100.7" || h[2].LossPct != 50 || h[2].Sent != 2 {
		t.Fatalf("a star then an answer is half loss, with the address that answered: %+v", h[2])
	}
	if h[1].AvgMs != 27.2 {
		t.Fatalf("%+v", h[1])
	}
}

func TestParseWindowsTracert(t *testing.T) {
	h := parseSystemTrace(windowsTrace)
	if len(h) != 4 {
		t.Fatalf("%d hops: %+v", len(h), h)
	}
	if h[0].IP == nil || *h[0].IP != "192.168.1.1" || h[0].Sent != 3 || h[0].AvgMs != 0.5 {
		t.Fatalf("<1 ms counts as half a millisecond: %+v", h[0])
	}
	if h[1].IP != nil || h[1].LossPct != 100 || h[1].Sent != 3 {
		t.Fatalf("'Request timed out.' has no address: %+v", h[1])
	}
	if h[3].IP == nil || *h[3].IP != "93.184.216.34" || h[3].AvgMs != 35 {
		t.Fatalf("%+v", h[3])
	}
}

func TestParseTraceIgnoresNoiseAndEmptyOutput(t *testing.T) {
	for _, in := range []string{"", "\n\n", "traceroute: unknown host nope.invalid\n", "Unable to resolve target system name nope.invalid.\n", "garbage 12 ms\n"} {
		if h := parseSystemTrace(in); len(h) != 0 {
			t.Fatalf("%q gave %+v", in, h)
		}
	}
	if h := parseSystemTrace("\r\n  1     2 ms     3 ms     2 ms  [fe80::1]\r\n  2  2001:db8::1  5 ms  6 ms\r\n"); len(h) != 2 || h[1].IP == nil || *h[1].IP != "2001:db8::1" {
		t.Fatalf("IPv6 and Windows line endings: %+v", h)
	}
}

func TestSystemTraceCommandPerOS(t *testing.T) {
	n, a := systemTraceCommand("windows", "x.test")
	if n != "tracert" || a[len(a)-1] != "x.test" || a[0] != "-d" {
		t.Fatal(n, a)
	}
	n, a = systemTraceCommand("darwin", "x.test")
	if n != "traceroute" || a[0] != "-n" || a[len(a)-1] != "x.test" {
		t.Fatal(n, a)
	}
	if n2, _ := systemTraceCommand("linux", "x.test"); n2 != "traceroute" {
		t.Fatal(n2)
	}
}

func TestTraceToAppRunsTheTool(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "fake-traceroute")
	os.WriteFile(bin, []byte("#!/bin/sh\ncat <<'EOF'\n"+linuxTrace+"EOF\n"), 0o755)
	t.Setenv("TRACEROUTE_BIN", bin)
	if h := traceToApp(context.Background(), "x.test"); len(h) != 5 {
		t.Fatalf("%+v", h)
	}
	t.Setenv("TRACEROUTE_BIN", filepath.Join(dir, "does-not-exist"))
	if h := traceToApp(context.Background(), "x.test"); h != nil {
		t.Fatalf("a missing tool is not an error, just no route: %+v", h)
	}
}

func TestRoutesAreTracedNowAndThenAndSoonerAfterAFailure(t *testing.T) {
	e := &endpointAgent{}
	if !e.traceDue("t1", false) {
		t.Fatal("first time: trace")
	}
	if e.traceDue("t1", false) {
		t.Fatal("a healthy test is not traced again straight away")
	}
	e.lastTrace["t1"] = time.Now().Add(-3 * time.Minute)
	if e.traceDue("t1", false) {
		t.Fatal("three minutes is too soon for a healthy test")
	}
	if !e.traceDue("t1", true) {
		t.Fatal("three minutes is long enough after a failure")
	}
	if !e.traceDue("t2", false) {
		t.Fatal("each test has its own clock")
	}
}

func TestOnlyTestsWithARouteAreTraced(t *testing.T) {
	cases := map[string]string{
		"http": "https://intranet.example.com/login", "tcp": "db.example.com:5432", "ping": "gw.example.com", "ssl": "example.com", "dns": "example.com",
	}
	want := map[string]string{"http": "intranet.example.com", "tcp": "db.example.com", "ping": "gw.example.com", "ssl": "example.com", "dns": ""}
	for typ, target := range cases {
		if got := traceHostFor(endpointTest{Type: typ, Target: target}); got != want[typ] {
			t.Errorf("%s %s: %q, want %q", typ, target, got, want[typ])
		}
	}
}
