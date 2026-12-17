package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestStreamLiveSendsOnlyWhatChanged(t *testing.T) {
	var mu sync.Mutex
	var posts []livePost
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/agent/jobs/7/live" || r.Header.Get("Authorization") != "Bearer tok" {
			t.Errorf("unexpected %s %q", r.URL.Path, r.Header.Get("Authorization"))
		}
		b, _ := io.ReadAll(r.Body)
		var p livePost
		_ = json.Unmarshal(b, &p)
		mu.Lock()
		posts = append(posts, p)
		mu.Unlock()
		w.WriteHeader(204)
	}))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.token = "tok"
	dir := t.TempDir()
	stop := a.streamLive(context.Background(), 7, dir, "Starting the browser", 20*time.Millisecond)
	time.Sleep(60 * time.Millisecond) // the update sent at once goes out before the test has written anything
	os.WriteFile(filepath.Join(dir, "steps.json"), []byte(`[{"step":"open","state":"running","ms":0}]`), 0o644)
	time.Sleep(120 * time.Millisecond)
	os.WriteFile(filepath.Join(dir, "frame.jpg"), []byte("\xff\xd8jpeg"), 0o644)
	time.Sleep(120 * time.Millisecond)
	os.WriteFile(filepath.Join(dir, "steps.json"), []byte(`[{"step":"open","state":"done","ms":50}]`), 0o644)
	stop()
	mu.Lock()
	defer mu.Unlock()
	var steps, frames int
	for _, p := range posts {
		if p.Steps != nil {
			steps++
		}
		if p.Frame != "" {
			frames++
			if b, _ := base64.StdEncoding.DecodeString(p.Frame); !strings.HasPrefix(string(b), "\xff\xd8") {
				t.Fatal("the frame must arrive intact")
			}
		}
	}
	if steps != 3 || frames != 1 {
		t.Fatalf("an unchanged file is not sent again (the first update is the one sent at once): %d step updates, %d frames from %d posts", steps, frames, len(posts))
	}
	if len(posts) == 0 || !strings.Contains(string(posts[0].Steps), "Starting the browser") {
		t.Fatalf("the page fills in at once, before the browser has drawn anything: %+v", posts)
	}
}

func TestWatchCancelStopsTheTestWhenThePersonCancelsIt(t *testing.T) {
	var mu sync.Mutex
	asked, answer := 0, false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/agent/jobs/9/cancelled" || r.Header.Get("Authorization") != "Bearer tok" {
			t.Errorf("unexpected %s", r.URL.Path)
		}
		mu.Lock()
		asked++
		a := answer
		mu.Unlock()
		json.NewEncoder(w).Encode(map[string]bool{"cancelled": a})
	}))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.token = "tok"
	called := make(chan struct{}, 1)
	stop := a.watchCancel(context.Background(), 9, func() { called <- struct{}{} })
	defer stop()
	time.Sleep(1300 * time.Millisecond)
	select {
	case <-called:
		t.Fatal("nobody cancelled it")
	default:
	}
	mu.Lock()
	answer = true
	mu.Unlock()
	select {
	case <-called:
	case <-time.After(3 * time.Second):
		t.Fatalf("the cancel was not noticed (asked %d times)", asked)
	}
}

// Real browser, streamed. Opt in with AGENT_TEST_BROWSER_DIR (a tests folder with node_modules):
// the test copies the fixture next to
// a spec of its own and checks that the steps and a picture of the page really come out while it
// runs.
func TestLiveStreamFromARealBrowserRun(t *testing.T) {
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
	os.WriteFile(filepath.Join(dir, "live.spec.ts"), []byte(`import { test } from './monitor-fixture';
test('slow journey', async ({ page, monitor }) => {
  await page.setExtraHTTPHeaders({ Authorization: 'Bearer LEAKED-TOKEN-VALUE', 'X-Trace': 'visible-value' });
  await monitor.timed('open the page', async () => { await page.goto(process.env.MONITOR_BASE_URL!); });
  await monitor.timed('think about it', async () => { await page.waitForTimeout(2500); });
  await monitor.timed('interact', async () => {
    // a banner that pushes the page down (a layout shift) and a click handler that keeps the page busy (a slow interaction)
    await page.evaluate(() => { const d = document.createElement('div'); d.style.height = '300px'; d.textContent = 'late banner'; document.body.prepend(d); });
    await page.waitForTimeout(100);
    await page.evaluate(() => { document.body.addEventListener('click', () => { const t = performance.now(); while (performance.now() - t < 260); }); });
    await page.mouse.click(40, 40);
    await page.waitForTimeout(400);
  });
});
`), 0o644)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Set-Cookie", "sid=LEAKED-SESSION-VALUE; Path=/; HttpOnly")
		w.Header().Set("X-Served-By", "test-server")
		w.Write([]byte("<title>t</title><h1 style='font-size:80px'>Hello live</h1>"))
	}))
	defer target.Close()

	var mu sync.Mutex
	var steps [][]struct {
		Step  string `json:"step"`
		State string `json:"state"`
		Ms    int64  `json:"ms"`
	}
	frames := 0
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p struct {
			Steps []struct {
				Step  string `json:"step"`
				State string `json:"state"`
				Ms    int64  `json:"ms"`
			} `json:"steps"`
			Frame string `json:"frame"`
		}
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &p)
		mu.Lock()
		if p.Steps != nil {
			steps = append(steps, p.Steps)
		}
		if raw, _ := base64.StdEncoding.DecodeString(p.Frame); len(raw) > 2 && raw[0] == 0xff && raw[1] == 0xd8 {
			frames++
		}
		mu.Unlock()
		w.WriteHeader(204)
	}))
	defer cp.Close()
	a := newTestAgent(t, cp.URL)
	a.testsDir = dir
	out := a.runBrowser(context.Background(), Job{JobID: 5, Live: true, Check: Check{Slug: "b", Type: "browser", Target: target.URL, Config: map[string]any{"spec": "live.spec.ts", "pw_filmstrip": "manual"}}})
	if out.Result.Status != "passed" {
		t.Fatalf("%+v", out.Result)
	}
	mu.Lock()
	defer mu.Unlock()
	sawRunning, sawDone := false, false
	for _, s := range steps {
		for _, x := range s {
			if x.Step == "think about it" && x.State == "running" {
				sawRunning = true
			}
			if x.Step == "think about it" && x.State == "done" && x.Ms >= 2000 {
				sawDone = true
			}
		}
	}
	if !sawRunning || !sawDone || frames < 1 {
		t.Fatalf("running=%v done=%v frames=%d, updates=%d", sawRunning, sawDone, frames, len(steps))
	}
	t.Logf("%d step updates, %d pictures", len(steps), frames)

	// what the timeline needs: when each step started, and a picture after each one, kept because a
	// person asked to watch this run
	var data struct {
		Spans []struct {
			Step    string `json:"step"`
			StartMs int64  `json:"startMs"`
			Ms      int64  `json:"ms"`
		} `json:"step_spans"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil || len(data.Spans) != 3 {
		t.Fatalf("step spans: %s (%v)", out.Result.Data, err)
	}
	if data.Spans[1].StartMs < data.Spans[0].StartMs+data.Spans[0].Ms-5 || data.Spans[1].Ms < 2000 {
		t.Fatalf("the second step starts after the first ends: %+v", data.Spans)
	}
	// the pictures cost time, but not measured time: the 2.5 s wait is what the step reports, with
	// only a little more on top
	if data.Spans[1].Ms > 3200 {
		t.Fatalf("a step's time must not include its own picture: %d ms", data.Spans[1].Ms)
	}
	// Core Web Vitals, captured without the spec asking: paint times, the layout shift and the slow
	// click
	var nav map[string]struct {
		LcpMs    float64 `json:"lcpMs"`
		FcpMs    float64 `json:"fcpMs"`
		ClsValue float64 `json:"clsValue"`
		InpMs    float64 `json:"inpMs"`
	}
	if err := json.Unmarshal(out.Result.Navigation, &nav); err != nil || len(nav) == 0 {
		t.Fatalf("navigation: %s (%v)", out.Result.Navigation, err)
	}
	for label, v := range nav {
		if v.FcpMs <= 0 || v.LcpMs <= 0 || v.ClsValue <= 0 || v.InpMs < 200 {
			t.Fatalf("vitals for %q: %+v (want paint times, a layout shift and an interaction of at least 200 ms)", label, v)
		}
		t.Logf("vitals %q: lcp=%.0f cls=%.3f inp=%.0f", label, v.LcpMs, v.ClsValue, v.InpMs)
	}
	// headers of the requests, with credentials removed before they leave this machine
	raw := string(out.Result.Requests)
	if strings.Contains(raw, "LEAKED") {
		t.Fatalf("a credential left the agent: %s", raw)
	}
	var reqs []struct {
		URL        string            `json:"url"`
		ReqHeaders map[string]string `json:"reqHeaders"`
		ResHeaders map[string]string `json:"resHeaders"`
	}
	if err := json.Unmarshal(out.Result.Requests, &reqs); err != nil || len(reqs) == 0 {
		t.Fatalf("requests: %s (%v)", raw, err)
	}
	h := reqs[0]
	if !strings.HasPrefix(h.ReqHeaders["authorization"], "[redacted") || h.ReqHeaders["x-trace"] != "visible-value" || h.ResHeaders["set-cookie"] != "sid=[redacted]; Path=/; HttpOnly" || h.ResHeaders["x-served-by"] != "test-server" {
		t.Fatalf("headers: %+v", h)
	}
	if out.ArtifactPath == "" {
		t.Fatal("an on-demand run keeps its filmstrip")
	}
	defer os.Remove(out.ArtifactPath)
	f, _ := os.Open(out.ArtifactPath)
	defer f.Close()
	gz, _ := gzip.NewReader(f)
	tr := tar.NewReader(gz)
	film := 0
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		if strings.Contains(h.Name, "film-") && strings.HasSuffix(h.Name, ".jpg") {
			film++
		}
	}
	if film < 2 {
		t.Fatalf("expected a picture after each step, found %d", film)
	}
}

// A cancelled on-demand test is stopped and reports nothing: the slow target below would take ten seconds.
func TestACancelledOnDemandTestStopsAndReportsNothing(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(10 * time.Second):
		case <-r.Context().Done():
		}
	}))
	defer slow.Close()
	cp := newFakeCP(t, Job{JobID: 5, Manual: true, Check: Check{Slug: "slow", Type: "http", Target: slow.URL, TimeoutSeconds: 20}})
	var asked sync.WaitGroup
	asked.Add(1)
	var once sync.Once
	mux := cp.srv.Config.Handler.(*http.ServeMux)
	mux.HandleFunc("/api/v1/agent/jobs/5/cancelled", func(w http.ResponseWriter, r *http.Request) {
		once.Do(asked.Done)
		json.NewEncoder(w).Encode(map[string]bool{"cancelled": true})
	})
	a := newTestAgent(t, cp.srv.URL)
	a.manualSem = make(chan struct{}, 1)
	ctx, stop := context.WithTimeout(context.Background(), 6*time.Second)
	defer stop()
	start := time.Now()
	done := make(chan struct{})
	go func() { a.Run(ctx); close(done) }()
	asked.Wait()
	time.Sleep(1500 * time.Millisecond) // long enough for it to have been stopped and, were it going to, reported
	cp.mu.Lock()
	n := len(cp.results)
	cp.mu.Unlock()
	if n != 0 {
		t.Fatalf("a cancelled test must not report a result, got %d", n)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("it should have stopped at once, not run to its end")
	}
	stop()
	<-done
}

// A no-code test reports which target found each step's element, and times its groups of steps: the numbers reach the run's data. Opt in with
// AGENT_TEST_BROWSER_DIR like the test above.
func TestNoCodeGroupsAndSelectorsReachTheRun(t *testing.T) {
	src := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if src == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	dir := t.TempDir()
	for _, f := range []string{"monitor-fixture.ts", "quality.ts", "vantageprobe-steps.ts", "playwright.config.ts", "package.json", "tsconfig.json"} {
		b, err := os.ReadFile(filepath.Join(src, f))
		if err != nil {
			t.Fatal(err)
		}
		os.WriteFile(filepath.Join(dir, f), b, 0o644)
	}
	if err := os.Symlink(filepath.Join(src, "node_modules"), filepath.Join(dir, "node_modules")); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "nocode.spec.ts"), []byte(`import { test } from './monitor-fixture';
import { runSteps, type Step } from './vantageprobe-steps';
const STEPS: Step[] = [
  { action: 'goto', value: process.env.MONITOR_BASE_URL!, group: 'Open' },
  { action: 'fill', name: 'Email', targets: ['label=Gone label', 'css=#em'], value: 'a@b.test', group: 'Sign in' },
  { action: 'click', name: 'Go', targets: ['role=button[name="Go"]'], group: 'Sign in' },
  { action: 'assertVisible', targets: ['text=Done'] },
];
test('no-code', async ({ page, monitor }) => { await runSteps(page, monitor, STEPS); });
`), 0o644)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<title>t</title><input id=em aria-label=Email><button onclick=\"document.body.append('Done')\">Go</button>"))
	}))
	defer target.Close()
	a := newTestAgent(t, "http://127.0.0.1:1")
	a.testsDir = dir
	out := a.runBrowser(context.Background(), Job{JobID: 6, Check: Check{Slug: "nc", Type: "browser", Target: target.URL, Config: map[string]any{"spec": "nocode.spec.ts"}}})
	if out.Result.Status != "passed" {
		t.Fatalf("%+v", out.Result)
	}
	var data struct {
		Selectors []struct {
			Step    string `json:"step"`
			Used    string `json:"used"`
			Index   int    `json:"index"`
			Matches int    `json:"matches"`
		} `json:"selectors"`
		Groups []struct {
			Group string `json:"group"`
			Steps int    `json:"steps"`
			Ms    int64  `json:"ms"`
		} `json:"groups"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil {
		t.Fatal(err)
	}
	if len(data.Groups) != 2 || data.Groups[0].Group != "Open" || data.Groups[1].Group != "Sign in" || data.Groups[1].Steps != 2 {
		t.Fatalf("groups: %s", out.Result.Data)
	}
	var email string
	for _, s := range data.Selectors {
		if strings.Contains(s.Step, "Email") {
			email = s.Used
			if s.Index != 1 || s.Matches != 1 {
				t.Fatalf("the label that is gone was skipped for the next one: %+v", s)
			}
		}
	}
	if email != "css=#em" || len(data.Selectors) < 3 {
		t.Fatalf("selectors: %s", out.Result.Data)
	}
}

// A browser test that fails says where it stopped and keeps Playwright's whole message, with the run's secret values removed.
func TestARealBrowserFailureSaysWhereItStopped(t *testing.T) {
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
	os.WriteFile(filepath.Join(dir, "fail.spec.ts"), []byte(`import { test, expect } from './monitor-fixture';
test('checkout', async ({ page, monitor }) => {
  await monitor.timed('open the cart', async () => { await page.goto(process.env.MONITOR_BASE_URL! + '/cart?session=abc'); });
  await monitor.timed('pay', async () => {
    await expect(page.getByTestId('total')).toHaveText(process.env.VANTAGEPROBE_SECRET_EXPECTED!, { timeout: 1500 });
  });
});
`), 0o644)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte(`<title>cart</title><p data-testid="total">0.00</p>`))
	}))
	defer target.Close()
	a := newTestAgent(t, "http://127.0.0.1:1")
	a.testsDir = dir
	out := a.runBrowser(context.Background(), Job{JobID: 6, Check: Check{Slug: "b", Type: "browser", Target: target.URL,
		Env:    map[string]string{"VANTAGEPROBE_SECRET_EXPECTED": "s3cret-total-42"},
		Config: map[string]any{"spec": "fail.spec.ts"}}})
	if out.Result.Status != "failed" {
		t.Fatalf("the test should fail: %+v", out.Result)
	}
	var data struct {
		Failure browserFailure `json:"failure"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil {
		t.Fatal(err)
	}
	f := data.Failure
	if f.Step != "pay" {
		t.Fatalf("stopped in %q, want pay", f.Step)
	}
	if !strings.HasSuffix(f.URL, "/cart") || strings.Contains(f.URL, "session") {
		t.Fatalf("the page is kept without its query: %q", f.URL)
	}
	if !strings.Contains(f.Detail, "getByTestId('total')") || !strings.Contains(f.Detail, `"0.00"`) {
		t.Fatalf("the message keeps the element and what it found: %s", f.Detail)
	}
	if strings.Contains(f.Detail, "s3cret-total-42") || strings.Contains(string(out.Result.Data), "s3cret-total-42") {
		t.Fatalf("a secret value reached the result: %s", f.Detail)
	}
}

// A real browser on a page with known accessibility problems and a heavy script: the run reports the problems, a score and the weight,
// warns about budgets it went over, and fails on them only when the check says budgets are a requirement.
func TestARealBrowserRunMeasuresQuality(t *testing.T) {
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
	os.WriteFile(filepath.Join(dir, "shop.spec.ts"), []byte(`import { test, expect } from './monitor-fixture';
test('shop', async ({ page, monitor }) => {
  await monitor.timed('open', async () => { await page.goto(process.env.MONITOR_BASE_URL! + '/'); });
  await expect(page.locator('h1')).toHaveText('Shop');
});
`), 0o644)
	big := strings.Repeat("/* padding */", 20000) // about 260 KB of JavaScript
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/app.js" {
			w.Header().Set("Content-Type", "text/javascript")
			w.Write([]byte(big))
			return
		}
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte(`<!doctype html><html lang="en"><title>Shop</title><h1>Shop</h1><img src="/logo.png"><input id="q"><button></button>
<script src="/app.js"></script>`))
	}))
	defer target.Close()
	a := newTestAgent(t, "http://127.0.0.1:1")
	a.testsDir = dir
	budgets := map[string]any{"js_kb": 100, "a11y_issues": "0", "page_kb": 5000}
	out := a.runBrowser(context.Background(), Job{JobID: 7, Check: Check{Slug: "q", Type: "browser", Target: target.URL,
		Config: map[string]any{"spec": "shop.spec.ts", "budgets": budgets}}})
	if out.Result.Status != "passed" {
		t.Fatalf("budgets only warn by default: %+v", out.Result)
	}
	var data struct {
		Quality struct {
			Score *int `json:"score"`
			A11y  struct {
				Serious int `json:"serious"`
				Issues  []struct {
					Rule string `json:"rule"`
				} `json:"issues"`
			} `json:"a11y"`
			Weight struct {
				ByType map[string]struct {
					Bytes int `json:"bytes"`
				} `json:"byType"`
			} `json:"weight"`
			Over []string `json:"over"`
		} `json:"quality"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil {
		t.Fatal(err)
	}
	q := data.Quality
	rules := map[string]bool{}
	for _, i := range q.A11y.Issues {
		rules[i.Rule] = true
	}
	if !rules["image-alt"] || !rules["label"] || !rules["button-name"] || q.A11y.Serious != 3 {
		t.Fatalf("accessibility problems: %+v", q.A11y)
	}
	if q.Score == nil || *q.Score <= 0 || *q.Score > 100 {
		t.Fatalf("no performance score: %+v", q)
	}
	if q.Weight.ByType["js"].Bytes < 200_000 {
		t.Fatalf("the script's weight: %+v", q.Weight)
	}
	if len(q.Over) != 2 || !strings.HasPrefix(q.Over[0], "JavaScript ") || !strings.Contains(q.Over[1], "3 serious accessibility problems") {
		t.Fatalf("over budget: %q %s", q.Over, out.Result.Data)
	}
	// Budgets as a requirement: the same run fails, and says why.
	out = a.runBrowser(context.Background(), Job{JobID: 8, Check: Check{Slug: "q", Type: "browser", Target: target.URL,
		Config: map[string]any{"spec": "shop.spec.ts", "budgets": budgets, "budget_enforce": "fail"}}})
	if out.Result.Status != "failed" || !strings.HasPrefix(out.Result.Error, "Over budget: JavaScript ") {
		t.Fatalf("an enforced budget fails the run: %s %q", out.Result.Status, out.Result.Error)
	}
	// Turned off: nothing is measured.
	out = a.runBrowser(context.Background(), Job{JobID: 9, Check: Check{Slug: "q", Type: "browser", Target: target.URL,
		Config: map[string]any{"spec": "shop.spec.ts", "quality": false, "budgets": budgets, "budget_enforce": "fail"}}})
	if out.Result.Status != "passed" || strings.Contains(string(out.Result.Data), `"quality"`) {
		t.Fatalf("quality off: %s %s", out.Result.Status, out.Result.Data)
	}
}

// A scheduled run nobody watches sends nothing and takes no pictures; once someone opens its page the steps and pictures flow, and
// the run's own measurements and kept evidence are the same as without a viewer.
func TestScheduledBrowserRunStreamsOnlyOnceWatched(t *testing.T) {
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
	os.WriteFile(filepath.Join(dir, "sched.spec.ts"), []byte(`import { test } from './monitor-fixture';
test('slow', async ({ page, monitor }) => {
  await monitor.timed('open', async () => { await page.goto(process.env.MONITOR_BASE_URL!); });
  await monitor.timed('wait', async () => { await page.waitForTimeout(4000); });
});
`), 0o644)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<title>t</title><h1>Hello</h1>"))
	}))
	defer target.Close()
	run := func(watchAfter time.Duration) (steps, frames int, out runOutput) {
		var mu sync.Mutex
		begin := time.Now()
		cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			if strings.HasSuffix(r.URL.Path, "/watched") {
				json.NewEncoder(w).Encode(map[string]bool{"watched": watchAfter > 0 && time.Since(begin) > watchAfter})
				return
			}
			var p struct {
				Steps json.RawMessage `json:"steps"`
				Frame string          `json:"frame"`
			}
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &p)
			if p.Steps != nil {
				steps++
			}
			if raw, _ := base64.StdEncoding.DecodeString(p.Frame); len(raw) > 2 && raw[0] == 0xff && raw[1] == 0xd8 {
				frames++
			}
			w.WriteHeader(204)
		}))
		defer cp.Close()
		a := newTestAgent(t, cp.URL)
		a.testsDir = dir
		out = a.runBrowser(context.Background(), Job{JobID: 6, Check: Check{Slug: "s", Type: "browser", Target: target.URL, Config: map[string]any{"spec": "sched.spec.ts"}}})
		mu.Lock()
		defer mu.Unlock()
		return
	}
	steps, frames, out := run(0)
	if out.Result.Status != "passed" || steps != 0 || frames != 0 {
		t.Fatalf("unwatched: status %s, %d step updates, %d pictures", out.Result.Status, steps, frames)
	}
	if out.ArtifactPath != "" {
		os.Remove(out.ArtifactPath)
		t.Fatal("a scheduled run keeps no filmstrip just because it could be watched")
	}
	steps, frames, out = run(1500 * time.Millisecond)
	if out.ArtifactPath != "" {
		os.Remove(out.ArtifactPath)
		t.Fatal("watching a scheduled run does not turn on its filmstrip")
	}
	if out.Result.Status != "passed" || steps < 1 || frames < 1 {
		t.Fatalf("watched: status %s, %d step updates, %d pictures", out.Result.Status, steps, frames)
	}
}

// A picture the test is still writing (an empty or half-written file) is not sent and not marked as sent: the finished file has the same
// timestamp when the clock is coarse, and would otherwise never go out.
func TestStreamLiveWaitsForAPictureThatIsStillBeingWritten(t *testing.T) {
	var mu sync.Mutex
	var frames []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var p livePost
		_ = json.Unmarshal(b, &p)
		if p.Frame != "" {
			mu.Lock()
			frames = append(frames, p.Frame)
			mu.Unlock()
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.token = "tok"
	dir := t.TempDir()
	f := filepath.Join(dir, "frame.jpg")
	at := time.Now().Add(-time.Second)
	if err := os.WriteFile(f, nil, 0o644); err != nil { // truncated, not yet written
		t.Fatal(err)
	}
	_ = os.Chtimes(f, at, at)
	stop := a.streamLive(context.Background(), 7, dir, "Starting the browser", 20*time.Millisecond)
	time.Sleep(120 * time.Millisecond) // several polls see the empty file
	if err := os.WriteFile(f, []byte("\xff\xd8jpeg"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(f, at, at) // the same timestamp as the empty file had
	time.Sleep(120 * time.Millisecond)
	stop()
	mu.Lock()
	defer mu.Unlock()
	if len(frames) != 1 {
		t.Fatalf("the finished picture is sent once, after the empty one is skipped: got %d", len(frames))
	}
	if b, _ := base64.StdEncoding.DecodeString(frames[0]); !strings.HasPrefix(string(b), "\xff\xd8") {
		t.Fatal("the frame must arrive intact")
	}
}
