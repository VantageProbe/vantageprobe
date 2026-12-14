package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func envOf(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func byName(fs []Finding, name string) *Finding {
	for i := range fs {
		if fs[i].Name == name {
			return &fs[i]
		}
	}
	return nil
}

func controlPlane(t *testing.T, status int, date func() time.Time) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if date != nil {
			w.Header().Set("Date", date().UTC().Format(http.TimeFormat))
		}
		w.WriteHeader(status)
		io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestClockSkewIsMeasuredFromTheServersDate(t *testing.T) {
	var c clockSkew
	now := time.Now()
	c.observe(now, now.Add(100*time.Millisecond), now.Add(-10*time.Minute).UTC().Format(http.TimeFormat))
	if ms, ok := c.get(); !ok || ms > -595_000 || ms < -605_000 {
		t.Fatalf("ten minutes behind: %d %v", ms, ok)
	}
	c.observe(now, now.Add(100*time.Millisecond), now.Add(2*time.Hour).UTC().Format(http.TimeFormat))
	if ms, _ := c.get(); ms < 7_190_000 || ms > 7_210_000 {
		t.Fatalf("two hours ahead: %d", ms)
	}
	c.observe(now, now, now.UTC().Format(http.TimeFormat))
	if ms, _ := c.get(); absInt(ms) > 1500 {
		t.Fatalf("the same second is within the Date header's resolution: %d", ms)
	}
	var none clockSkew
	none.observe(now, now, "not a date")
	none.observe(now, now, "")
	if _, ok := none.get(); ok {
		t.Fatal("a bad header is ignored")
	}
}

func TestSpoolStatusCountsWaitingResultsAndTheirAge(t *testing.T) {
	dir := t.TempDir()
	if n, age := spoolStatus(dir); n != 0 || age != 0 {
		t.Fatalf("%d %d", n, age)
	}
	for i, ago := range []time.Duration{time.Minute, 2 * time.Hour, 5 * time.Second} {
		f := filepath.Join(dir, strings.Repeat("a", i+1)+".json")
		os.WriteFile(f, []byte("{}"), 0o644)
		os.Chtimes(f, time.Now().Add(-ago), time.Now().Add(-ago))
	}
	os.WriteFile(filepath.Join(dir, "x.tar.gz"), []byte("evidence"), 0o644) // evidence belongs to a result, it is not one
	if n, age := spoolStatus(dir); n != 3 || age < 7190 || age > 7210 {
		t.Fatalf("%d results, oldest %d s", n, age)
	}
}

func TestHealthcheckLooksAtTheAliveFile(t *testing.T) {
	dir := t.TempDir()
	if err := healthcheck(dir, time.Minute); err == nil || !strings.Contains(err.Error(), "not reached") {
		t.Fatalf("never reached: %v", err)
	}
	a := &Agent{spoolDir: dir}
	a.markAlive()
	if err := healthcheck(dir, time.Minute); err != nil {
		t.Fatalf("just reached: %v", err)
	}
	old := time.Now().Add(-10 * time.Minute)
	os.Chtimes(aliveFile(dir), old, old)
	if err := healthcheck(dir, 3*time.Minute); err == nil || !strings.Contains(err.Error(), "ago") {
		t.Fatalf("stale: %v", err)
	}
}

func TestHeartbeatCarriesTheAgentsHealthAndKeepsTheAliveFile(t *testing.T) {
	bodies := make(chan map[string]any, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Date", time.Now().Add(-3*time.Minute).UTC().Format(http.TimeFormat))
		if r.URL.Path == "/api/v1/agent/heartbeat" {
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			json.Unmarshal(b, &m)
			select {
			case bodies <- m:
			default:
			}
		}
		w.Write([]byte(`{"ok":true,"features":[]}`))
	}))
	defer srv.Close()
	spool := t.TempDir()
	os.WriteFile(filepath.Join(spool, "1-1.json"), []byte("{}"), 0o644)
	t.Setenv("CONTROL_URL", srv.URL)
	t.Setenv("AGENT_TOKEN", "syn_x")
	t.Setenv("SPOOL_DIR", spool)
	t.Setenv("TESTS_DIR", t.TempDir())
	t.Setenv("AGENT_DETECT_CLOUD", "false")
	a, err := newAgent()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.heartbeatLoop(ctx); close(done) }()
	var got map[string]any
	select {
	case got = <-bodies:
	case <-time.After(5 * time.Second):
		t.Fatal("no heartbeat arrived")
	}
	for i := 0; i < 100 && healthcheck(spool, time.Minute) != nil; i++ { // the file is written once the reply has been read
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done
	h, _ := got["health"].(map[string]any)
	if h == nil || h["spool_depth"] != float64(1) || h["tools"] == nil || h["uptime_s"] == nil || h["os"] == nil {
		t.Fatalf("heartbeat body: %+v", got)
	}
	if _, ok := h["clock_skew_ms"]; ok {
		t.Fatal("the first heartbeat is sent before any server time is known")
	}
	if err := healthcheck(spool, time.Minute); err != nil {
		t.Fatalf("an accepted heartbeat keeps the file fresh: %v", err)
	}
	r := a.healthReport()
	if ms, _ := r["clock_skew_ms"].(int64); ms > -170_000 || ms < -190_000 {
		t.Fatalf("after the response the skew is known: %+v", r)
	}
}

func TestNoProxyRules(t *testing.T) {
	env := envOf(map[string]string{"HTTPS_PROXY": "proxy.corp:3128", "HTTP_PROXY": "http://plain.corp:8080", "NO_PROXY": "localhost, .internal.example, corp.example,10.0.0.0/8,db.example:5432,*.svc"})
	cases := []struct {
		url   string
		proxy string
	}{
		{"https://vantageprobe.example.com", "http://proxy.corp:3128"}, {"http://vantageprobe.example.com", "http://plain.corp:8080"},
		{"https://cp.internal.example", ""}, {"https://corp.example", ""}, {"https://a.b.corp.example", ""}, {"https://notcorp.example", "http://proxy.corp:3128"},
		{"https://10.2.3.4", ""}, {"https://11.2.3.4", "http://proxy.corp:3128"}, {"https://db.example:5432", ""}, {"https://db.example:443", "http://proxy.corp:3128"},
		{"https://api.svc", ""}, {"https://127.0.0.1:8443", ""}, {"http://localhost:8080", ""},
	}
	for _, c := range cases {
		u, _ := url.Parse(c.url)
		got := ""
		if p := proxyFor(env, u); p != nil {
			got = p.String()
		}
		if got != c.proxy {
			t.Errorf("%s: got %q, want %q", c.url, got, c.proxy)
		}
	}
	u, _ := url.Parse("https://x.example")
	if proxyFor(envOf(map[string]string{"HTTPS_PROXY": "p:1", "NO_PROXY": "*"}), u) != nil || proxyFor(envOf(nil), u) != nil {
		t.Error("* turns every proxy off, and no setting means no proxy")
	}
}

func TestDoctorOnAHealthyAgent(t *testing.T) {
	srv := controlPlane(t, 200, nil)
	dir := t.TempDir()
	fs := doctor(context.Background(), envOf(map[string]string{"CONTROL_URL": srv.URL, "AGENT_TOKEN": "syn_abc", "SPOOL_DIR": dir, "TESTS_DIR": t.TempDir(), "AGENT_DETECT_CLOUD": "false", "CLOUD_METADATA_URL": "http://127.0.0.1:1"}))
	for _, n := range []string{"settings", "connect", "control plane", "clock", "spool"} {
		if f := byName(fs, n); f == nil || f.Level != LevelOK {
			t.Errorf("%s: %+v", n, f)
		}
	}
	var lines []string
	code := printDoctor(func(l string) { lines = append(lines, l) }, []Finding{{LevelOK, "a", "fine", ""}, {LevelWarn, "b", "hmm", "do this"}})
	if code != 0 || len(lines) != 3 || !strings.Contains(lines[2], "fix: do this") || !strings.HasPrefix(lines[0], "ok ") {
		t.Fatalf("%d %q", code, lines)
	}
	if printDoctor(func(string) {}, []Finding{{LevelFail, "x", "bad", ""}}) != 1 {
		t.Fatal("a failure is exit status 1")
	}
}

func TestDoctorSaysWhatIsWrongAndHowToFixIt(t *testing.T) {
	spool := t.TempDir()
	base := map[string]string{"AGENT_TOKEN": "syn_abc", "SPOOL_DIR": spool, "TESTS_DIR": t.TempDir(), "AGENT_DETECT_CLOUD": "false"}
	with := func(over map[string]string) func(string) string {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range over {
			m[k] = v
		}
		return envOf(m)
	}
	run := func(env func(string) string) []Finding { return doctor(context.Background(), env) }

	if f := byName(run(with(nil)), "settings"); f == nil || f.Level != LevelFail || !strings.Contains(f.Detail, "CONTROL_URL is not set") {
		t.Errorf("no address: %+v", f)
	}
	if f := byName(run(with(map[string]string{"CONTROL_URL": "ftp://x"})), "settings"); f == nil || f.Level != LevelFail {
		t.Errorf("not http: %+v", f)
	}
	srv := controlPlane(t, 200, nil)
	if f := byName(run(with(map[string]string{"CONTROL_URL": srv.URL, "AGENT_TOKEN": ""})), "settings"); f == nil || f.Level != LevelFail || !strings.Contains(f.Fix, "Add the agent") {
		t.Errorf("no token: %+v", f)
	}
	if f := byName(run(with(map[string]string{"CONTROL_URL": srv.URL, "AGENT_TOKEN": "enr_abc"})), "settings"); f == nil || f.Level != LevelWarn || !strings.Contains(f.Detail, "syn_") {
		t.Errorf("enrollment token: %+v", f)
	}
	if f := byName(run(with(map[string]string{"CONTROL_URL": "http://nonexistent-host.invalid:8080"})), "dns"); f == nil || f.Level != LevelFail {
		t.Errorf("unresolvable: %+v", f)
	}
	if f := byName(run(with(map[string]string{"CONTROL_URL": "http://127.0.0.1:1"})), "connect"); f == nil || f.Level != LevelFail || !strings.Contains(f.Fix, "outbound") {
		t.Errorf("refused: %+v", f)
	}
	for status, want := range map[int]string{401: "rejected the token", 403: "disabled", 500: "HTTP 500", 429: "rate limiting"} {
		s := controlPlane(t, status, nil)
		fs := run(with(map[string]string{"CONTROL_URL": s.URL}))
		f := byName(fs, "token")
		if f == nil {
			f = byName(fs, "control plane")
		}
		if f == nil || !strings.Contains(f.Detail, want) || f.Fix == "" {
			t.Errorf("%d: %+v", status, f)
		}
	}
	behind := controlPlane(t, 200, func() time.Time { return time.Now().Add(-20 * time.Minute) })
	if f := byName(run(with(map[string]string{"CONTROL_URL": behind.URL})), "clock"); f == nil || f.Level != LevelFail || !strings.Contains(f.Detail, "ahead of") || !strings.Contains(f.Detail, "20 min") {
		t.Errorf("clock far off: %+v", f)
	}
	a := controlPlane(t, 200, func() time.Time { return time.Now().Add(2 * time.Minute) })
	if f := byName(run(with(map[string]string{"CONTROL_URL": a.URL})), "clock"); f == nil || f.Level != LevelWarn || !strings.Contains(f.Detail, "behind") {
		t.Errorf("clock a little off: %+v", f)
	}
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("{}")) }))
	defer tlsSrv.Close()
	if f := byName(run(with(map[string]string{"CONTROL_URL": tlsSrv.URL})), "tls"); f == nil || f.Level != LevelFail || !strings.Contains(f.Fix, "SSL_CERT_FILE") {
		t.Errorf("untrusted certificate: %+v", f)
	}
	if f := byName(run(with(map[string]string{"CONTROL_URL": "https://vantageprobe.example.com", "HTTPS_PROXY": "http://user:secret@127.0.0.1:1"})), "proxy"); f == nil || strings.Contains(f.Detail, "secret") || !strings.Contains(f.Detail, "127.0.0.1:1") {
		t.Errorf("a proxy is shown without its password: %+v", f)
	}
	notDir := filepath.Join(t.TempDir(), "file")
	os.WriteFile(notDir, []byte("x"), 0o644)
	if f := byName(run(with(map[string]string{"CONTROL_URL": srv.URL, "SPOOL_DIR": notDir})), "spool"); f == nil || f.Level != LevelFail {
		t.Errorf("spool is a file: %+v", f)
	}
	os.WriteFile(filepath.Join(spool, "9-9.json"), []byte("{}"), 0o644)
	if f := byName(run(with(map[string]string{"CONTROL_URL": srv.URL})), "spool"); f == nil || f.Level != LevelWarn || !strings.Contains(f.Detail, "1 result waiting") {
		t.Errorf("results waiting: %+v", f)
	}
	fs := run(with(map[string]string{"CONTROL_URL": srv.URL, "TESTS_DIR": "/definitely/not/here"}))
	if f := byName(fs, "browser"); f == nil || f.Level != LevelWarn || !strings.Contains(f.Fix, "image") {
		t.Errorf("no browser runtime: %+v", f)
	}
	if f := byName(run(with(map[string]string{"CONTROL_URL": "http://203.0.113.9:8080"})), "settings"); f == nil {
		t.Error("plain http to a public address is flagged")
	} else {
		var warned bool
		for _, x := range run(with(map[string]string{"CONTROL_URL": "http://203.0.113.9:8080", "HTTPS_PROXY": "http://127.0.0.1:1"})) {
			if x.Level == LevelWarn && strings.Contains(x.Detail, "plain http") {
				warned = true
			}
		}
		if !warned {
			t.Error("no warning about plain http")
		}
	}
}
