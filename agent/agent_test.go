package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeControlPlane implements just enough of the agent API.
type fakeControlPlane struct {
	mu        sync.Mutex
	jobs      []Job
	results   []Result
	artifacts map[int64][]byte
	failPosts bool
	srv       *httptest.Server
}

func newFakeCP(t *testing.T, jobs ...Job) *fakeControlPlane {
	f := &fakeControlPlane{jobs: jobs, artifacts: map[int64][]byte{}}
	mux := http.NewServeMux()
	auth := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer test-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("/api/v1/agent/heartbeat", auth(func(w http.ResponseWriter, r *http.Request) {}))
	mux.HandleFunc("/api/v1/agent/jobs/next", auth(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if len(f.jobs) == 0 {
			time.Sleep(100 * time.Millisecond)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		j := f.jobs[0]
		f.jobs = f.jobs[1:]
		json.NewEncoder(w).Encode(j)
	}))
	mux.HandleFunc("/api/v1/agent/results", auth(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.failPosts {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		var res Result
		json.NewDecoder(r.Body).Decode(&res)
		f.results = append(f.results, res)
	}))
	mux.HandleFunc("/api/v1/agent/results/", auth(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		defer f.mu.Unlock()
		var id int64
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if len(parts) >= 5 {
			json.Unmarshal([]byte(parts[4]), &id)
		}
		f.artifacts[id] = b
	}))
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeControlPlane) waitResults(t *testing.T, n int) []Result {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		f.mu.Lock()
		got := len(f.results)
		out := append([]Result(nil), f.results...)
		f.mu.Unlock()
		if got >= n {
			return out
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d results", n)
	return nil
}

func newTestAgent(t *testing.T, cpURL string) *Agent {
	return &Agent{
		controlURL: cpURL, token: "test-token", hostname: "test-host",
		testsDir: t.TempDir(), spoolDir: t.TempDir(),
		api: &http.Client{Timeout: 5 * time.Second}, poll: &http.Client{Timeout: 5 * time.Second},
		browserSem: make(chan struct{}, 1), otherSem: make(chan struct{}, 5),
	}
}

func TestHTTPTCPDNSChecks(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bad":
			w.WriteHeader(500)
		default:
			w.Write([]byte("hello world"))
		}
	}))
	defer target.Close()
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()

	cp := newFakeCP(t,
		Job{JobID: 1, Check: Check{Slug: "ok", Type: "http", Target: target.URL, TimeoutSeconds: 5}},
		Job{JobID: 2, Check: Check{Slug: "500", Type: "http", Target: target.URL + "/bad", TimeoutSeconds: 5}},
		Job{JobID: 3, Check: Check{Slug: "body", Type: "http", Target: target.URL, TimeoutSeconds: 5, Config: map[string]any{"body_contains": "nope"}}},
		Job{JobID: 4, Check: Check{Slug: "tcp", Type: "tcp", Target: ln.Addr().String(), TimeoutSeconds: 5}},
		Job{JobID: 5, Check: Check{Slug: "tcp-closed", Type: "tcp", Target: "127.0.0.1:1", TimeoutSeconds: 5}},
		Job{JobID: 6, Check: Check{Slug: "dns", Type: "dns", Target: "localhost", TimeoutSeconds: 5}},
		Job{JobID: 7, Check: Check{Slug: "nope", Type: "bogus", Target: "x", TimeoutSeconds: 5}},
	)
	a := newTestAgent(t, cp.srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.Run(ctx)

	byID := map[int64]Result{}
	for _, r := range cp.waitResults(t, 7) {
		byID[r.JobID] = r
	}
	want := map[int64]string{1: "passed", 2: "failed", 3: "failed", 4: "passed", 5: "failed", 6: "passed", 7: "failed"}
	for id, st := range want {
		if byID[id].Status != st {
			t.Errorf("job %d: status %q, want %q (error=%q)", id, byID[id].Status, st, byID[id].Error)
		}
	}
	if _, ok := byID[1].Steps["wait"]; !ok {
		t.Errorf("http result missing the wait step: %+v", byID[1].Steps)
	}
	if byID[2].Error == "" || byID[3].Error == "" || byID[7].Error == "" {
		t.Errorf("failures should carry an error message")
	}
}

func TestSpoolAndDrain(t *testing.T) {
	cp := newFakeCP(t)
	cp.failPosts = true
	a := newTestAgent(t, cp.srv.URL)
	ctx := context.Background()

	art := filepath.Join(t.TempDir(), "a.tar.gz")
	os.WriteFile(art, []byte("fake-artifact"), 0o644)
	a.deliver(ctx, Result{JobID: 42, Status: "failed", HasArtifacts: true}, art)

	files, _ := filepath.Glob(filepath.Join(a.spoolDir, "*"))
	if len(files) != 2 {
		t.Fatalf("expected json + tar.gz in spool, got %v", files)
	}
	cp.mu.Lock()
	cp.failPosts = false
	cp.mu.Unlock()
	a.drainSpool(ctx)

	if res := cp.waitResults(t, 1); res[0].JobID != 42 {
		t.Fatalf("wrong result: %+v", res)
	}
	if string(cp.artifacts[42]) != "fake-artifact" {
		t.Fatalf("artifact not uploaded: %q", cp.artifacts[42])
	}
	if left, _ := filepath.Glob(filepath.Join(a.spoolDir, "*")); len(left) != 0 {
		t.Fatalf("spool not cleaned: %v", left)
	}
}

func TestTarGzDir(t *testing.T) {
	d := t.TempDir()
	os.MkdirAll(filepath.Join(d, "html"), 0o755)
	os.WriteFile(filepath.Join(d, "html", "index.html"), []byte("<h1>x</h1>"), 0o644)
	p, err := tarGzDir(d)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(p)
	f, _ := os.Open(p)
	defer f.Close()
	gz, _ := gzip.NewReader(f)
	tr := tar.NewReader(gz)
	var names []string
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		names = append(names, h.Name)
	}
	if strings.Join(names, ",") != "html,html/index.html" {
		t.Fatalf("unexpected entries: %v", names)
	}
}

func TestBrowserSpecPathCannotEscape(t *testing.T) {
	a := newTestAgent(t, "http://unused")
	out := a.runBrowser(context.Background(), Job{JobID: 1, Check: Check{Slug: "x", Type: "browser",
		Config: map[string]any{"spec": "../../etc/passwd"}}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "not found") {
		t.Fatalf("expected not-found failure, got %+v", out.Result)
	}
}

// Real browser run. Opt in:
//
//	AGENT_TEST_BROWSER_DIR=/path/to/tests-dir (with node_modules + monitor-fixture.ts + a smoke.spec.ts)
func TestBrowserCheck(t *testing.T) {
	src := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if src == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	// the test writes its own spec next to the fixture: one that passes on the page that says Hello and fails on the other
	dir := t.TempDir()
	for _, f := range []string{"monitor-fixture.ts", "quality.ts", "playwright.config.ts", "package.json", "tsconfig.json"} {
		if b, err := os.ReadFile(filepath.Join(src, f)); err == nil {
			os.WriteFile(filepath.Join(dir, f), b, 0o644)
		}
	}
	if err := os.Symlink(filepath.Join(src, "node_modules"), filepath.Join(dir, "node_modules")); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "smoke.spec.ts"), []byte(`import { test, expect } from './monitor-fixture';
test('smoke', async ({ page, monitor }) => {
  await monitor.timed('open', async () => { await page.goto(process.env.MONITOR_BASE_URL!); });
  await monitor.timed('greeting', async () => { await expect(page.getByRole('heading')).toHaveText('Hello', { timeout: 2000 }); });
});
`), 0o644)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		if r.URL.Path == "/bad" {
			w.Write([]byte("<h1>Wrong</h1>"))
			return
		}
		w.Write([]byte("<title>t</title><h1>Hello</h1>"))
	}))
	defer target.Close()

	a := newTestAgent(t, "http://unused")
	a.testsDir = dir
	ok := a.runBrowser(context.Background(), Job{JobID: 100, Check: Check{Slug: "b", Type: "browser", Target: target.URL,
		Config: map[string]any{"spec": "smoke.spec.ts"}}})
	if ok.Result.Status != "passed" || len(ok.Result.Steps) == 0 || ok.ArtifactPath != "" {
		t.Fatalf("pass case wrong: %+v artifact=%q", ok.Result, ok.ArtifactPath)
	}
	bad := a.runBrowser(context.Background(), Job{JobID: 101, Check: Check{Slug: "b", Type: "browser", Target: target.URL + "/bad",
		Config: map[string]any{"spec": "smoke.spec.ts"}}})
	if bad.Result.Status != "failed" || bad.ArtifactPath == "" {
		t.Fatalf("fail case wrong: %+v artifact=%q", bad.Result, bad.ArtifactPath)
	}
	defer os.Remove(bad.ArtifactPath)
	t.Logf("pass steps=%v nav=%s", ok.Result.Steps, ok.Result.Navigation)
	t.Logf("fail error=%q artifact=%s", bad.Result.Error, bad.ArtifactPath)
}

func TestControlPlaneTestsSync(t *testing.T) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range map[string]string{"a.spec.ts": "// v1", "lib/helper.ts": "// h"} {
		tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		tw.Write([]byte(body))
	}
	tw.Close()
	gz.Close()
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.Header.Get("Authorization") != "Bearer tok" {
			w.WriteHeader(401)
			return
		}
		if r.Header.Get("If-None-Match") == `"abc"` {
			w.WriteHeader(304)
			return
		}
		w.Header().Set("ETag", `"abc"`)
		w.Write(buf.Bytes())
	}))
	defer srv.Close()
	dir := filepath.Join(t.TempDir(), "tests")
	os.MkdirAll(filepath.Join(dir, "node_modules"), 0o755)
	os.WriteFile(filepath.Join(dir, "old.spec.ts"), []byte("old"), 0o644)
	a := &Agent{controlURL: srv.URL, token: "tok", testsDir: dir}
	etag := filepath.Join(t.TempDir(), "etag")
	changed, err := a.cpSyncOnce(context.Background(), etag)
	if err != nil || !changed {
		t.Fatalf("first sync: %v changed=%v", err, changed)
	}
	if _, err := os.Stat(filepath.Join(dir, "old.spec.ts")); err == nil {
		t.Fatal("deleted file should be gone")
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "lib", "helper.ts")); string(b) != "// h" {
		t.Fatal("nested file missing")
	}
	if _, err := os.Stat(filepath.Join(dir, "node_modules")); err != nil {
		t.Fatal("node_modules must survive")
	}
	changed, err = a.cpSyncOnce(context.Background(), etag)
	if err != nil || changed {
		t.Fatalf("second sync should be a 304: %v changed=%v", err, changed)
	}
}

// A browser check created right after a deploy must not fail with "spec not found" just because the
// agent's
// periodic sync has not run yet: the runner asks the sync loop for an immediate sync and looks
// again.
func TestMissingSpecTriggersImmediateSync(t *testing.T) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	body := "// new"
	tw.WriteHeader(&tar.Header{Name: "new.spec.ts", Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
	tw.Write([]byte(body))
	tw.Close()
	gz.Close()
	var mu sync.Mutex
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		first := hits == 1
		mu.Unlock()
		if first { // the startup sync happens before the deploy: nothing there yet
			w.Header().Set("ETag", `"v0"`)
			writeEmptyTarGz(w)
			return
		}
		w.Header().Set("ETag", `"v1"`)
		w.Write(buf.Bytes())
	}))
	defer srv.Close()
	t.Setenv("TESTS_SYNC", "controlplane")
	t.Setenv("TESTS_SYNC_INTERVAL", "3600") // the periodic sync must not be what saves us
	dir := filepath.Join(t.TempDir(), "tests")
	os.MkdirAll(dir, 0o755)
	a := &Agent{controlURL: srv.URL, token: "tok", testsDir: dir, spoolDir: t.TempDir(), syncKick: make(chan chan struct{})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.cpSyncLoop(ctx)
	for i := 0; ; i++ { // wait for the startup sync
		mu.Lock()
		h := hits
		mu.Unlock()
		if h >= 1 {
			break
		}
		if i > 200 {
			t.Fatal("startup sync never ran")
		}
		time.Sleep(10 * time.Millisecond)
	}
	rctx, rcancel := context.WithTimeout(ctx, 10*time.Second)
	defer rcancel()
	a.refreshTests(rctx)
	if b, err := os.ReadFile(filepath.Join(dir, "new.spec.ts")); err != nil || string(b) != body {
		t.Fatalf("spec should be there after refreshTests: %v %q", err, b)
	}
	// No sync loop at all: refreshTests must give up rather than hang.
	idle := &Agent{syncKick: make(chan chan struct{})}
	start := time.Now()
	idle.refreshTests(context.Background())
	if time.Since(start) > 10*time.Second {
		t.Fatal("refreshTests hung without a sync loop")
	}
}

func writeEmptyTarGz(w io.Writer) {
	gz := gzip.NewWriter(w)
	tar.NewWriter(gz).Close()
	gz.Close()
}

// After the agent container is recreated, the tests folder is back to the image's seed copy while
// the spool
// volume survives. The next sync must download the deployed specs again, not trust an old ETag.
func TestSyncAfterContainerRecreate(t *testing.T) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	body := "// deployed"
	tw.WriteHeader(&tar.Header{Name: "deployed.spec.ts", Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
	tw.Write([]byte(body))
	tw.Close()
	gz.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.WriteHeader(304)
			return
		}
		w.Header().Set("ETag", `"v1"`)
		w.Write(buf.Bytes())
	}))
	defer srv.Close()
	t.Setenv("TESTS_SYNC", "controlplane")
	t.Setenv("TESTS_SYNC_INTERVAL", "3600")
	spool := t.TempDir() // survives the "recreate"
	run := func(dir string) {
		a := &Agent{controlURL: srv.URL, token: "tok", testsDir: dir, spoolDir: spool, syncKick: make(chan chan struct{})}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go a.cpSyncLoop(ctx)
		for i := 0; i < 300; i++ {
			if _, err := os.Stat(filepath.Join(dir, "deployed.spec.ts")); err == nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("deployed spec never arrived")
	}
	run(filepath.Join(t.TempDir(), "tests"))
	// New container: a fresh tests folder holding only the image's seed spec, same spool.
	seed := filepath.Join(t.TempDir(), "tests")
	os.MkdirAll(seed, 0o755)
	os.WriteFile(filepath.Join(seed, "seed.spec.ts"), []byte("// seed"), 0o644)
	run(seed)
}

// Secrets arrive already substituted; an undefined one must fail the run with a clear message
// instead of running with an empty value.
func TestMissingSecretFailsClearly(t *testing.T) {
	a := &Agent{}
	if v := a.runOnce(context.Background(), Job{JobID: 9, Check: Check{Type: "http", Target: "http://127.0.0.1:1/", MissingVars: []string{"baseUrl"}}}); !strings.Contains(v.Result.Error, "variable baseUrl") {
		t.Fatalf("missing variable should fail clearly, got %+v", v.Result)
	}
	out := a.runOnce(context.Background(), Job{JobID: 1, Check: Check{Type: "http", Target: "http://127.0.0.1:1/", MissingSecrets: []string{"API_TOKEN", "DB_PASS"}}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "API_TOKEN, DB_PASS is not defined") {
		t.Fatalf("%+v", out.Result)
	}
	var j Job
	if err := json.Unmarshal([]byte(`{"job_id":3,"check":{"type":"browser","target":"x","env":{"VANTAGEPROBE_SECRET_A":"v"},"missing_secrets":["B"]}}`), &j); err != nil ||
		j.Check.Env["VANTAGEPROBE_SECRET_A"] != "v" || j.Check.MissingSecrets[0] != "B" {
		t.Fatalf("job json: %v %+v", err, j.Check)
	}
}

// Real browser, several devices in one result. Opt in with the same variables as TestBrowserCheck,
// plus
// MONITOR_CHROME_PATH (an installed Chrome) and MONITOR_VIDEO=off if recording is not available.
func TestBrowserDeviceMatrix(t *testing.T) {
	dir := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if dir == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<meta name=viewport content='width=device-width,initial-scale=1'><title>t</title><h1>Hello</h1>"))
	}))
	defer target.Close()
	spec := filepath.Join(dir, "matrix-smoke.spec.ts")
	os.WriteFile(spec, []byte(`import { test, expect } from './monitor-fixture';
test.use({ monitorMeta: { id: 'matrix', name: 'matrix', suite: 'smoke', target: 'x' } });
test('width', async ({ page, monitor }) => {
  await page.goto(process.env.MONITOR_BASE_URL!);
  const w = await page.evaluate(() => innerWidth);
  await monitor.timed('width-' + w, async () => {});
  await expect(page.locator('h1')).toHaveText(process.env.VANTAGEPROBE_ENV === 'default' ? 'Hello' : 'Hello');
});
`), 0o644)
	defer os.Remove(spec)
	a := newTestAgent(t, "http://unused")
	a.testsDir = dir
	out := a.runBrowser(context.Background(), Job{JobID: 300, Check: Check{Slug: "m", Type: "browser", Target: target.URL, Config: map[string]any{"spec": "matrix-smoke.spec.ts", "devices": []any{"Desktop", "iPhone 13", "Pixel 7"}}}})
	if out.Result.Status != "passed" {
		t.Fatalf("%+v", out.Result)
	}
	var d struct {
		Devices []deviceRun `json:"devices"`
	}
	json.Unmarshal(out.Result.Data, &d)
	if len(d.Devices) != 3 || d.Devices[1].Device != "iPhone 13" || d.Devices[1].Status != "passed" {
		t.Fatalf("%s", out.Result.Data)
	}
	var widths []string
	for k := range out.Result.Steps {
		if i := strings.Index(k, "width-"); i > 0 {
			widths = append(widths, k)
		}
	}
	sort.Strings(widths)
	t.Logf("steps: %v", widths)
	joined := strings.Join(widths, ",")
	if !strings.Contains(joined, "iPhone 13: width-390") || !strings.Contains(joined, "Pixel 7: width-412") || !strings.Contains(joined, "Desktop: width-1280") {
		t.Fatalf("each device should render at its own width: %v", widths)
	}
	// a failure on one device fails the check and names it
	bad := a.runBrowser(context.Background(), Job{JobID: 301, Check: Check{Slug: "m", Type: "browser", Target: target.URL, Config: map[string]any{"spec": "matrix-smoke.spec.ts", "devices": "Desktop, Nokia 3310"}}})
	if bad.Result.Status != "failed" || !strings.Contains(bad.Result.Error, "Nokia 3310") {
		t.Fatalf("%+v", bad.Result)
	}
	if bad.ArtifactPath != "" {
		os.Remove(bad.ArtifactPath)
	}
}

func TestKilledByTimeout(t *testing.T) {
	for msg, want := range map[string]bool{
		"":                                     true,
		"signal: killed":                       true,
		"mtr failed: signal: killed":           true,
		"Get \"x\": context deadline exceeded": true,
		"HTTP 503 from https://x":              false,
		"certificate is not trusted":           false,
	} {
		if got := killedByTimeout(msg); got != want {
			t.Errorf("killedByTimeout(%q) = %v, want %v", msg, got, want)
		}
	}
}

// A poll that is cut off because the agent is stopping must end the loop. It once fell through and
// ran an empty job, which was then
// reported as a failure ("unsupported check type") when the agent next started.
func TestShutdownDuringPollRunsNothing(t *testing.T) {
	var posted atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/jobs/next") {
			<-r.Context().Done() // a long poll with no job
			return
		}
		if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/results") {
			posted.Add(1)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer cp.Close()
	a := newTestAgent(t, cp.URL)
	a.syncKick = make(chan chan struct{})
	a.batchIn = make(chan pendingResult)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Run(ctx); close(done) }()
	time.Sleep(300 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after the context was cancelled")
	}
	if n := posted.Load(); n != 0 {
		t.Fatalf("%d results were posted; a stopped poll has nothing to report", n)
	}
	if files, _ := filepath.Glob(filepath.Join(a.spoolDir, "*.json")); len(files) != 0 {
		t.Fatalf("spooled %d results on shutdown: %v", len(files), files)
	}
}

// A check that the agent's own shutdown interrupts is not a failed check.
func TestInterruptedCheckIsNotReported(t *testing.T) {
	cp := newFakeCP(t)
	defer cp.srv.Close()
	a := newTestAgent(t, cp.srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer slow.Close()
	go func() { time.Sleep(200 * time.Millisecond); cancel() }()
	a.execute(ctx, Job{JobID: 7, Check: Check{Slug: "slow", Type: "http", Target: slow.URL, TimeoutSeconds: 30}})
	if files, _ := filepath.Glob(filepath.Join(a.spoolDir, "*.json")); len(files) != 0 {
		t.Fatalf("an interrupted check was spooled as a result: %v", files)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.results) != 0 {
		t.Fatalf("an interrupted check was reported: %+v", cp.results)
	}
}

func TestHTTPReportsWireSizeAndRate(t *testing.T) {
	page := strings.Repeat("<p>hello</p>", 4000) // 48 kB of text that compresses well
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			w.Header().Set("Content-Encoding", "gzip")
			gz := gzip.NewWriter(w)
			_, _ = gz.Write([]byte(page))
			_ = gz.Close()
			return
		}
		_, _ = w.Write([]byte(page))
	}))
	defer srv.Close()
	out := runHTTP(t.Context(), Check{Target: srv.URL, Config: map[string]any{"proxy": "direct", "body_contains": "hello"}})
	if out.Result.Status != "passed" {
		t.Fatalf("%s", out.Result.Error)
	}
	var d struct {
		Bytes int   `json:"bytes"`
		Wire  int64 `json:"wire_bytes"`
	}
	_ = json.Unmarshal(out.Result.Data, &d)
	if d.Bytes != len(page) || d.Wire <= 0 || d.Wire >= int64(len(page))/4 {
		t.Fatalf("bytes %d (want %d), wire %d (want a small fraction of it)", d.Bytes, len(page), d.Wire)
	}
}

// A new agent started with the command the Agents page shows sets no TESTS_SYNC. It must still take
// the tests deployed in the interface; only "off" turns that away.
func TestTestsSyncDefaultsToControlPlane(t *testing.T) {
	for in, want := range map[string]string{"": "controlplane", "controlplane": "controlplane", " Controlplane ": "controlplane", "off": "off", "OFF": "off"} {
		if got := testsSyncMode(in); got != want {
			t.Errorf("testsSyncMode(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestKeptEvidenceIsUploadedLater(t *testing.T) {
	cp := newFakeCP(t)
	a := newTestAgent(t, cp.srv.URL)
	art := filepath.Join(t.TempDir(), "a.tar.gz")
	os.WriteFile(art, []byte("late-evidence"), 0o644)
	a.keepEvidence(77, art)
	if _, err := os.Stat(art); err == nil {
		t.Fatal("the archive should have moved into the spool")
	}
	if kept, _ := filepath.Glob(filepath.Join(a.spoolDir, "77-*.evidence")); len(kept) != 1 {
		t.Fatalf("expected one kept archive, got %v", kept)
	}
	a.drainEvidence(context.Background())
	cp.mu.Lock()
	got := string(cp.artifacts[77])
	cp.mu.Unlock()
	if got != "late-evidence" {
		t.Fatalf("evidence not uploaded: %q", got)
	}
	if left, _ := filepath.Glob(filepath.Join(a.spoolDir, "*")); len(left) != 0 {
		t.Fatalf("spool not cleaned: %v", left)
	}
}

func TestKeptEvidenceIsCappedOldestFirst(t *testing.T) {
	dir := t.TempDir()
	mk := func(name string, size int, age time.Duration) string {
		p := filepath.Join(dir, name)
		os.WriteFile(p, make([]byte, size), 0o600)
		old := time.Now().Add(-age)
		os.Chtimes(p, old, old)
		return p
	}
	oldest := mk("1-1.evidence", 400, 3*time.Hour)
	newer := mk("2-2.evidence", 400, time.Hour)
	incoming := mk("3.tar.gz", 400, 0)
	if !makeRoomForEvidence(dir, incoming, 1000) {
		t.Fatal("400 bytes should fit once the oldest is gone")
	}
	if _, err := os.Stat(oldest); err == nil {
		t.Error("the oldest archive should have been evicted")
	}
	if _, err := os.Stat(newer); err != nil {
		t.Error("the newer archive should stay")
	}
	huge := mk("4.tar.gz", 2000, 0)
	if makeRoomForEvidence(dir, huge, 1000) {
		t.Error("an archive over the cap can never be kept")
	}
	if _, err := os.Stat(huge); err == nil {
		t.Error("and it should not be left behind")
	}
}

// tarGzDir writes dir as a .tar.gz in a temp file (entries are relative paths).
func tarGzDir(dir string) (string, error) { return tarGzFiltered(dir, nil) }
