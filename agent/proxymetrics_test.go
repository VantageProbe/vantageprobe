package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestProbeProxyMath(t *testing.T) {
	script := []struct {
		rtt time.Duration
		err error
	}{{10 * time.Millisecond, nil}, {14 * time.Millisecond, nil}, {0, errors.New("timeout")}, {12 * time.Millisecond, nil}, {0, errors.New("timeout")}}
	i := 0
	st := probeProxy(context.Background(), "proxy.corp:3128", len(script), time.Millisecond, func(context.Context, string) (time.Duration, error) {
		s := script[i]
		i++
		return s.rtt, s.err
	})
	// 3 of 5 answered: 40% loss; RTTs 10, 14, 12: average 12, jitter = (|14-10| + |12-14|) / 2 = 3
	if st.Sent != 5 || st.Received != 3 || st.LossPct != 40 || st.MinMs != 10 || st.MaxMs != 14 || st.AvgMs != 12 || st.JitterMs != 3 || st.Address != "proxy.corp:3128" || !st.Used {
		t.Fatalf("%+v", st)
	}
	dead := probeProxy(context.Background(), "x:1", 3, time.Millisecond, func(context.Context, string) (time.Duration, error) { return 0, errors.New("connection refused") })
	if dead.LossPct != 100 || dead.Received != 0 || dead.Error != "connection refused" || dead.AvgMs != 0 {
		t.Fatalf("%+v", dead)
	}
}

// Go reads HTTP(S)_PROXY once per process, so the cases that depend on the environment run in a
// fresh child process.
func TestEffectiveProxy(t *testing.T) {
	if os.Getenv("PROXY_TEST_CHILD") == "1" {
		effectiveProxyCases(t)
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestEffectiveProxy$", "-test.v")
	cmd.Env = append(os.Environ(), "PROXY_TEST_CHILD=1", "HTTPS_PROXY=http://envproxy.corp:3128", "HTTP_PROXY=http://envproxy.corp:3128", "NO_PROXY=internal.example.com", "https_proxy=", "http_proxy=", "no_proxy=")
	if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), "--- PASS: TestEffectiveProxy") {
		t.Fatalf("%v\n%s", err, out)
	}
}

func effectiveProxyCases(t *testing.T) {
	got := func(c Check) string {
		if u := effectiveProxy(c); u != nil {
			return proxyHostPort(u)
		}
		return "direct"
	}
	if g := got(Check{Type: "http", Target: "https://www.example.com/"}); g != "envproxy.corp:3128" {
		t.Fatalf("the agent's proxy applies: %s", g)
	}
	if g := got(Check{Type: "http", Target: "https://internal.example.com/"}); g != "direct" {
		t.Fatalf("NO_PROXY is honoured: %s", g)
	}
	if g := got(Check{Type: "http", Target: "https://www.example.com/", Config: map[string]any{"proxy": "direct"}}); g != "direct" {
		t.Fatalf("a check can opt out: %s", g)
	}
	if g := got(Check{Type: "api", Target: "https://www.example.com/", Config: map[string]any{"proxy": "http://own.corp:8080"}}); g != "own.corp:8080" {
		t.Fatalf("a check's own proxy wins: %s", g)
	}
	if g := got(Check{Type: "browser", Target: "https://www.example.com/", Config: map[string]any{"proxy": "socks5://s.corp"}}); g != "s.corp:1080" {
		t.Fatalf("browser checks and default ports: %s", g)
	}
}

// A real proxy (an HTTP CONNECT-capable server) in front of a real target: the check passes through
// it and the result carries the proxy's numbers.
func TestHTTPCheckThroughProxyReportsProxyMetrics(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("hello")) }))
	defer target.Close()
	var seen int
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen++ // an HTTP proxy receives the absolute URL
		resp, err := http.Get(r.URL.String())
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		defer resp.Body.Close()
		w.WriteHeader(resp.StatusCode)
		buf := make([]byte, 64)
		n, _ := resp.Body.Read(buf)
		_, _ = w.Write(buf[:n])
	}))
	defer proxy.Close()
	// the target is not on loopback-exempt names for Go's ProxyURL, which always applies the
	// explicit proxy
	c := Check{Type: "http", Target: target.URL, Config: map[string]any{"proxy": proxy.URL, "proxy_metrics": true, "proxy_probes": float64(5)}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out := withProxyMetrics(c, runHTTP(ctx, c))
	if out.Result.Status != "passed" {
		t.Fatalf("%+v", out.Result)
	}
	d := decode(t, out)
	p, _ := d["proxy"].(map[string]any)
	if p == nil || p["used"] != true || p["sent"].(float64) != 5 || p["received"].(float64) != 5 || p["loss_pct"] != nil && p["loss_pct"].(float64) != 0 || p["avg_ms"] == nil || p["method"] != "tcp" {
		t.Fatalf("%v", d)
	}
	if want := strings.TrimPrefix(proxy.URL, "http://"); p["address"] != want {
		t.Fatalf("address %v want %v", p["address"], want)
	}
	if seen == 0 {
		t.Fatal("the request did not go through the proxy")
	}
	// with the option off nothing is added; with no proxy in effect it says so
	if d2 := decode(t, withProxyMetrics(Check{Type: "http", Target: target.URL, Config: map[string]any{}}, runHTTP(ctx, Check{Type: "http", Target: target.URL}))); d2["proxy"] != nil {
		t.Fatalf("not requested: %v", d2)
	}
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("https_proxy", "")
	t.Setenv("http_proxy", "")
	direct := Check{Type: "http", Target: target.URL, Config: map[string]any{"proxy_metrics": true}}
	if p2, _ := decode(t, withProxyMetrics(direct, runHTTP(ctx, direct)))["proxy"].(map[string]any); p2 == nil || p2["used"] == true || !strings.Contains(p2["reason"].(string), "no proxy") {
		t.Fatalf("%v", p2)
	}
}

func TestProxyMetricsOnADeadProxy(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	c := Check{Type: "http", Target: "http://example.invalid/", Config: map[string]any{"proxy": "http://" + addr, "proxy_metrics": true, "proxy_probes": float64(3)}}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out := withProxyMetrics(c, runHTTP(ctx, c))
	p, _ := decode(t, out)["proxy"].(map[string]any)
	if out.Result.Status != "failed" || p == nil || p["loss_pct"].(float64) != 100 || p["error"] == nil {
		t.Fatalf("a dead proxy fails the check and is measured as 100%% loss: %+v %v", out.Result, p)
	}
}

// With proxy_path the result carries the hops to the proxy. Uses the real mtr when installed and
// the proxy on loopback.
func TestProxyPathHops(t *testing.T) {
	if _, err := exec.LookPath("mtr"); err != nil {
		t.Skip("mtr is not installed")
	}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer proxy.Close()
	u, _ := url.Parse(proxy.URL)
	hops, note := proxyPath(u)
	if len(hops) == 0 {
		t.Skipf("mtr could not trace here: %s", note)
	}
	last := hops[len(hops)-1]
	if last.IP == nil || *last.IP != "127.0.0.1" || last.Sent == 0 {
		t.Fatalf("%+v %q", hops, note)
	}
	// the path to the proxy is part of it by default, and can be turned off
	c := Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": proxy.URL, "proxy_metrics": true, "proxy_probes": float64(3), "proxy_path": false}}
	if p, _ := decode(t, withProxyMetrics(c, runOutput{}))["proxy"].(map[string]any); p == nil || p["hops"] != nil {
		t.Fatalf("no hops when turned off: %v", p)
	}
	delete(c.Config, "proxy_path")
	pathMu.Lock()
	pathCache = map[string]cachedPath{} // the first call's own measurement is not what is asked about
	pathMu.Unlock()
	p, _ := decode(t, withProxyMetrics(c, runOutput{}))["proxy"].(map[string]any)
	if hs, _ := p["hops"].([]any); len(hs) == 0 {
		t.Fatalf("hops expected: %v", p)
	}
}

// A redirect can lead to a host that goes through the proxy when the first address did not. What the network section says must follow what the run
// did, not a guess from the first address, or the network and transaction views of one run contradict each other.
func TestProxyOfRunFollowsTheRequestsThatWereSent(t *testing.T) {
	cases := []struct {
		name     string
		data     map[string]any
		wantAddr string
		wantNote bool
	}{
		{"one direct request", map[string]any{"url": "https://app.corp/"}, "", false},
		{"one request through the proxy", map[string]any{"url": "https://app.corp/", "proxy_addr": "gw.corp:3128"}, "gw.corp:3128", false},
		{"direct first, redirected through the proxy", map[string]any{
			"url": "https://app.corp/", "proxy_addr": "gw.corp:3128",
			"redirects": map[string]any{"hops": []any{map[string]any{"from": "https://app.corp/", "to": "https://login.example.com/", "status": 302.0}}},
		}, "gw.corp:3128", true},
		{"through the proxy first, then direct", map[string]any{
			"url":       "https://login.example.com/",
			"redirects": map[string]any{"hops": []any{map[string]any{"from": "https://login.example.com/", "to": "https://app.corp/", "status": 302.0, "via": "gw.corp:3128"}}},
		}, "gw.corp:3128", true},
		{"every hop through the same proxy", map[string]any{
			"url": "https://a.example.com/", "proxy_addr": "gw.corp:3128",
			"redirects": map[string]any{"hops": []any{map[string]any{"from": "https://a.example.com/", "to": "https://b.example.com/", "status": 301.0, "via": "gw.corp:3128"}}},
		}, "gw.corp:3128", false},
	}
	for _, c := range cases {
		addr, note := proxyOfRun(c.data)
		if addr != c.wantAddr || (note != "") != c.wantNote {
			t.Errorf("%s: got addr %q note %q; want addr %q note %v", c.name, addr, note, c.wantAddr, c.wantNote)
		}
	}
	// and the section a run carries says "used", with the address that was really used, even though the check's own settings predicted a direct connection
	direct := Check{Type: "http", Target: "https://app.corp/", Config: map[string]any{"proxy": "direct", "proxy_probes": float64(3), "proxy_path": false}}
	out := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"url": "https://app.corp/", "proxy_addr": "127.0.0.1:1"})}}
	var data map[string]any
	_ = json.Unmarshal(withProxyMetrics(direct, out).Result.Data, &data)
	p, _ := data["proxy"].(map[string]any)
	if p == nil || p["used"] != true || p["address"] != "127.0.0.1:1" {
		t.Fatalf("the section follows the run, not the prediction: %v", data["proxy"])
	}
}
