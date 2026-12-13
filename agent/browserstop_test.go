package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCertFailureNamesTheHostAndTheCause(t *testing.T) {
	net := json.RawMessage(`{"failed":[{"url":"https://cdn.test/a.js","failure":"net::ERR_ABORTED"},{"url":"https://api.internal.test/v1/me","failure":"net::ERR_CERT_AUTHORITY_INVALID"}]}`)
	got := certFailure(net)
	for _, want := range []string{"api.internal.test", "ERR_CERT_AUTHORITY_INVALID", "does not trust the certificate's issuer"} {
		if !strings.Contains(got, want) {
			t.Fatalf("%q lacks %q", got, want)
		}
	}
	if certFailure(json.RawMessage(`{"failed":[{"url":"https://x.test/","failure":"net::ERR_CONNECTION_REFUSED"}]}`)) != "" {
		t.Fatal("a refused connection is not a certificate problem")
	}
	if !strings.Contains(certFailure(json.RawMessage(`{"failed":[{"url":"https://x.test/","failure":"net::ERR_CERT_DATE_INVALID"}]}`)), "expired") {
		t.Fatal("an expired certificate says so")
	}
	if certFailure(nil) != "" || certFailure(json.RawMessage(`[]`)) != "" {
		t.Fatal("nothing to say about no network data")
	}
}

func TestStoppedAtLimitSaysWhere(t *testing.T) {
	if got := stoppedAtLimit(60, "0020 Sign in"); got != `stopped at the check's time limit of 60s, in step "0020 Sign in"` {
		t.Fatal(got)
	}
	if got := stoppedAtLimit(0, ""); got != "stopped at the check's time limit of 60s" {
		t.Fatal(got)
	}
}

// A browser test that would wait forever is stopped at the check's limit the way Ctrl-C would stop it, so it keeps its steps and says where it
// stopped, and a request refused for its certificate is named in the error instead of the run failing on time alone.
func TestBrowserStopsCleanlyAtTheLimitAndNamesACertificateFailure(t *testing.T) {
	src := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if src == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	dir := t.TempDir()
	for _, f := range []string{"monitor-fixture.ts", "quality.ts", "playwright.config.ts", "package.json", "tsconfig.json"} {
		if b, err := os.ReadFile(filepath.Join(src, f)); err == nil {
			os.WriteFile(filepath.Join(dir, f), b, 0o644)
		}
	}
	if err := os.Symlink(filepath.Join(src, "node_modules"), filepath.Join(dir, "node_modules")); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Write([]byte(`{"ok":true}`))
	}))
	api.TLS = &tls.Config{}
	api.StartTLS() // its certificate is one the browser does not trust
	defer api.Close()
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		// the page loads, then waits for data from an API whose certificate the browser refuses: it never shows "Ready"
		w.Write([]byte(`<title>t</title><h1>Loading</h1><script>fetch(` + "`" + api.URL + "/v1`" + `).then(()=>document.querySelector('h1').textContent='Ready')</script>`))
	}))
	defer page.Close()
	os.WriteFile(filepath.Join(dir, "wait.spec.ts"), []byte(`import { test, expect } from './monitor-fixture';
test('wait', async ({ page, monitor }) => {
  await monitor.timed('0010 Open', async () => { await page.goto(process.env.MONITOR_BASE_URL!); });
  await monitor.timed('0020 Wait for the data', async () => { await expect(page.getByRole('heading')).toHaveText('Ready', { timeout: 0 }); });
});
`), 0o644)

	a := newTestAgent(t, "http://unused")
	a.testsDir = dir
	limit := 25
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(limit)*time.Second+browserGrace)
	defer cancel()
	start := time.Now()
	out := a.runBrowser(ctx, Job{JobID: 300, Check: Check{Slug: "w", Type: "browser", Target: page.URL, TimeoutSeconds: limit,
		Config: map[string]any{"spec": "wait.spec.ts"}}})
	took := time.Since(start)
	if out.ArtifactPath != "" {
		defer os.Remove(out.ArtifactPath)
	}
	r := out.Result
	if r.Status != "failed" || r.RawStatus != "timedOut" {
		t.Fatalf("want a failed, timed-out run: %+v", r)
	}
	for _, want := range []string{"time limit of 25s", `"0020 Wait for the data"`, "certificate", "127.0.0.1"} {
		if !strings.Contains(r.Error, want) {
			t.Fatalf("error %q lacks %q", r.Error, want)
		}
	}
	if _, ok := r.Steps["0010 Open"]; !ok {
		t.Fatalf("the steps before the limit are kept: %v", r.Steps)
	}
	if took > time.Duration(limit)*time.Second+browserGrace {
		t.Fatalf("took %s, past the hard deadline", took)
	}
	t.Logf("took %s; error: %s", took.Round(time.Second), r.Error)
}
