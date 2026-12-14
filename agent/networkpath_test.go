package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPathTargetIsWhatTheCheckTalksTo(t *testing.T) {
	for _, c := range []struct {
		typ, target, host string
		port              int
	}{
		{"http", "https://shop.example.com/cart?x=1", "shop.example.com", 443},
		{"http", "http://intranet.local/", "intranet.local", 80},
		{"browser", "https://app.example.com:8443/login", "app.example.com", 8443},
		{"tcp", "db.example.com:5432", "db.example.com", 5432},
		{"websocket", "wss://stream.example.com/feed", "stream.example.com", 443},
	} {
		if h, p := pathTarget(Check{Type: c.typ, Target: c.target}); h != c.host || p != c.port {
			t.Fatalf("%s %s -> %s:%d", c.typ, c.target, h, p)
		}
	}
}

func TestNetworkPathIsOnByDefaultAndKeepsTheResult(t *testing.T) {
	in := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}}
	if out := withNetworkPath(Check{Type: "http", Target: "https://x.example", Config: map[string]any{"network_path": false}}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatal("turned off, the data is untouched")
	}
	if out := withNetworkPath(Check{Type: "bgp", Target: "x", Config: map[string]any{"network_path": true}}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatal("check types without a destination are left alone")
	}
	bin, argsFile := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)
	out := withNetworkPath(Check{Type: "http", Target: "https://shop.example.com/", Config: map[string]any{"network_path": true, "proxy": "direct"}}, in)
	var d struct {
		Status int    `json:"status_code"`
		Hops   []Hop  `json:"hops"`
		Target string `json:"path_target"`
	}
	if err := json.Unmarshal(out.Result.Data, &d); err != nil || d.Status != 200 || len(d.Hops) != 4 || d.Target != "shop.example.com" {
		t.Fatalf("%s (%v)", out.Result.Data, err)
	}
	args := mustRead(t, argsFile)
	if !strings.Contains(args, "-T -P 443 ") || !strings.Contains(args, "shop.example.com") {
		t.Fatalf("it traces the port the check uses: %q", args)
	}
}

func mustRead(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestNetworkPathThroughAProxyTracesTheProxy(t *testing.T) {
	bin, argsFile := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)
	in := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{})}}
	out := withNetworkPath(Check{Type: "http", Target: "https://shop.example.com/", Config: map[string]any{"network_path": true, "proxy": "http://proxy.corp:3128"}}, in)
	var d struct {
		Hops   []Hop  `json:"hops"`
		Target string `json:"path_target"`
		Note   string `json:"path_note"`
	}
	_ = json.Unmarshal(out.Result.Data, &d)
	if d.Target != "proxy.corp" || len(d.Hops) == 0 || !strings.Contains(d.Note, "proxy.corp:3128") {
		t.Fatalf("%s", out.Result.Data)
	}
	if args := mustRead(t, argsFile); !strings.Contains(args, "-P 3128 proxy.corp") {
		t.Fatalf("%q", args)
	}
}

// A TCP trace that only the first hop and the destination answer is replaced by the ICMP trace that
// shows the routers between.
func TestBestPathFallsBackWhenTCPShowsNoRouters(t *testing.T) {
	thin := `{"report":{"hubs":[{"count":1,"host":"10.0.0.1","Snt":5},{"count":2,"host":"???","Snt":5},{"count":3,"host":"???","Snt":5},{"count":4,"host":"93.184.216.34","Snt":5}]}}`
	full := `{"report":{"hubs":[{"count":1,"host":"10.0.0.1","Snt":5},{"count":2,"host":"172.16.0.1","Snt":5},{"count":3,"host":"203.0.113.9","Snt":5},{"count":4,"host":"93.184.216.34","Snt":5}]}}`
	dir := t.TempDir()
	bin := filepath.Join(dir, "mtr")
	script := "#!/bin/sh\nfor a in \"$@\"; do if [ \"$a\" = \"-T\" ]; then cat <<'EOF'\n" + thin + "\nEOF\nexit 0; fi; done\ncat <<'EOF'\n" + full + "\nEOF\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MTR_BIN", bin)
	hops, note, _ := bestPath(context.Background(), "example.com", 443, 1)
	if answeredHops(hops) != 4 || !strings.Contains(note, "ICMP") {
		t.Fatalf("%d answered, note %q", answeredHops(hops), note)
	}
	// when every method is equally thin the TCP trace stays, with a note about the silent routers
	bin2 := filepath.Join(t.TempDir(), "mtr")
	_ = os.WriteFile(bin2, []byte("#!/bin/sh\ncat <<'EOF'\n"+thin+"\nEOF\n"), 0o755)
	t.Setenv("MTR_BIN", bin2)
	hops, note, _ = bestPath(context.Background(), "example.com", 443, 1)
	if answeredHops(hops) != 2 || !strings.Contains(note, "do not reply") {
		t.Fatalf("%d answered, note %q", answeredHops(hops), note)
	}
}

func TestEveryTypeWithAHostGetsItsOwnPortInThePath(t *testing.T) {
	cases := []struct {
		typ, target string
		host        string
		port        int
	}{
		{"http", "https://shop.example.com/cart", "shop.example.com", 443},
		{"http", "http://shop.example.com:8080/", "shop.example.com", 8080},
		{"ssl", "shop.example.com", "shop.example.com", 443},
		{"tcp", "db.example.com:6000", "db.example.com", 6000},
		{"ssh", "bastion.example.com", "bastion.example.com", 22},
		{"ssh", "bastion.example.com:2222", "bastion.example.com", 2222},
		{"smtp", "mail.example.com", "mail.example.com", 587},
		{"ftp", "ftp://files.example.com", "files.example.com", 21},
		{"grpc", "api.example.com:50051", "api.example.com", 50051},
		{"postgres", "postgres://app@db.example.com/app", "db.example.com", 5432},
		{"postgres", "db.example.com", "db.example.com", 5432},
		{"mysql", "db.example.com:3307", "db.example.com", 3307},
		{"redis", "cache.example.com", "cache.example.com", 6379},
		{"mongodb", "mongodb://m.example.com", "m.example.com", 27017},
		{"ntp", "time.example.com", "time.example.com", 123},
		{"snmp", "switch.example.com", "switch.example.com", 161},
		{"sip", "sip.example.com", "sip.example.com", 5060},
	}
	for _, c := range cases {
		h, p := pathTarget(Check{Type: c.typ, Target: c.target})
		if h != c.host || p != c.port {
			t.Errorf("%s %q: got %s:%d, want %s:%d", c.typ, c.target, h, p, c.host, c.port)
		}
		if _, ok := pathCheckTypes[c.typ]; !ok {
			t.Errorf("%s should have a network path", c.typ)
		}
	}
	for _, typ := range []string{"bgp", "domain", "traceroute", "a2a", "perf"} {
		if _, ok := pathCheckTypes[typ]; ok {
			t.Errorf("%s has no single host to trace: it must not get a path of its own", typ)
		}
	}
}

func TestDNSPathGoesToTheNameServerItAsks(t *testing.T) {
	for _, c := range []struct {
		name string
		cfg  map[string]any
		host string
	}{
		{"named server", map[string]any{"server": "9.9.9.9"}, "9.9.9.9"},
		{"named server with a port", map[string]any{"server": "9.9.9.9:5353"}, "9.9.9.9"},
		{"first of several", map[string]any{"servers": "1.1.1.1, 8.8.8.8"}, "1.1.1.1"},
		{"a trace from the roots has no single server", map[string]any{"trace": true, "server": "9.9.9.9"}, ""},
	} {
		if h, p := pathTarget(Check{Type: "dns", Target: "example.com", Config: c.cfg}); h != c.host || (c.host != "" && p != 53) {
			t.Errorf("%s: got %s:%d, want %s:53", c.name, h, p, c.host)
		}
	}
}
