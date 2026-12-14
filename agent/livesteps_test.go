package main

import (
	"context"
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

// An on-demand API check streams each step as it runs: running, then done with its time, and the failing step with its error and
// how many steps the check has, so the live page can say "step 2 of 3" and why it stopped.
func TestOnDemandAPICheckStreamsItsSteps(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/broken" {
			w.WriteHeader(503)
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer target.Close()

	var mu sync.Mutex
	var seen [][]liveStep
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/agent/jobs/9/live" {
			w.WriteHeader(404)
			return
		}
		b, _ := io.ReadAll(r.Body)
		var p struct {
			Steps []liveStep `json:"steps"`
		}
		_ = json.Unmarshal(b, &p)
		if p.Steps != nil {
			mu.Lock()
			seen = append(seen, p.Steps)
			mu.Unlock()
		}
		w.WriteHeader(204)
	}))
	defer cp.Close()
	a := newTestAgent(t, cp.URL)

	steps := []any{
		map[string]any{"name": "health", "url": target.URL + "/health"},
		map[string]any{"name": "orders", "url": target.URL + "/broken"},
		map[string]any{"name": "never", "url": target.URL + "/never"},
	}
	j := Job{JobID: 9, Live: true, Check: Check{Type: "api", Config: map[string]any{"steps": steps}}}
	ctx, stop := a.liveSteps(context.Background(), j, nil)
	out := runAPI(ctx, j.Check)
	stop()
	if out.Result.Status != "failed" {
		t.Fatalf("want failed, got %s", out.Result.Status)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) == 0 {
		t.Fatal("nothing was streamed")
	}
	last := seen[len(seen)-1]
	if len(last) != 2 {
		t.Fatalf("want the two steps that ran, got %+v", last)
	}
	if last[0].Step != "health" || last[0].State != "done" || last[0].Of != 3 {
		t.Fatalf("first step: %+v", last[0])
	}
	if last[1].Step != "orders" || last[1].State != "failed" || !strings.Contains(last[1].Error, "503") {
		t.Fatalf("failed step: %+v", last[1])
	}
}

// A scheduled run keeps its board (a small file, so its page can be watched when someone opens it) but sends nothing until they do.
func TestScheduledAPICheckSendsNothingUnwatched(t *testing.T) {
	var mu sync.Mutex
	posts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if strings.HasSuffix(r.URL.Path, "/live") {
			posts++
		}
		mu.Unlock()
		json.NewEncoder(w).Encode(map[string]bool{"watched": false})
	}))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	ctx, stop := a.liveSteps(context.Background(), Job{JobID: 1, Check: Check{Type: "api"}}, nil)
	b := liveBoardFrom(ctx)
	if b == nil {
		t.Fatal("the steps are kept for a page that may be opened")
	}
	b.finish(b.start("x", 1), 5, "")
	time.Sleep(100 * time.Millisecond)
	stop()
	mu.Lock()
	defer mu.Unlock()
	if posts != 0 {
		t.Fatalf("nobody watches: %d posts", posts)
	}
	var nb *liveBoard
	nb.finish(nb.start("x", 1), 5, "boom") // safe on nil
}

func TestWatchViewerStreamsOnlyWhileSomeoneWatches(t *testing.T) {
	var mu sync.Mutex
	watched := false
	posts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if strings.HasSuffix(r.URL.Path, "/live") {
			posts++
			w.WriteHeader(204)
			return
		}
		json.NewEncoder(w).Encode(map[string]bool{"watched": watched})
	}))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	dir := t.TempDir()
	stop := a.watchViewer(context.Background(), 5, dir, "Starting", 20*time.Millisecond)
	defer stop()
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	if posts != 0 {
		t.Fatalf("nothing is sent before someone opens the page (%d)", posts)
	}
	watched = true
	mu.Unlock()
	time.Sleep(150 * time.Millisecond)
	mu.Lock()
	if posts == 0 {
		t.Fatal("it streams once the page is open")
	}
	mu.Unlock()
	if _, err := os.Stat(filepath.Join(dir, "watch")); err != nil {
		t.Fatal("the test is told to take pictures")
	}
	mu.Lock()
	watched = false
	mu.Unlock()
	time.Sleep(100 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(dir, "watch")); err == nil {
		t.Fatal("the pictures stop when they leave")
	}
}

func TestLiveErrorTextIsOneCleanLine(t *testing.T) {
	got := liveErrorText("\x1b[31mexpect(locator).toBeVisible() failed\x1b[39m\nCall log:\n  - waiting", nil)
	if got != "expect(locator).toBeVisible() failed" {
		t.Fatalf("got %q", got)
	}
	if got := liveErrorText("sent hunter2-secret to the server", []string{"hunter2-secret"}); strings.Contains(got, "hunter2") {
		t.Fatalf("secret value shown: %q", got)
	}
	if got := liveErrorText("Authorization: Bearer abcdefghijklmnop", nil); strings.Contains(got, "abcdefghijklmnop") {
		t.Fatalf("token shown: %q", got)
	}
	if got := liveErrorText(strings.Repeat("é", 400), nil); len([]rune(got)) != 300 {
		t.Fatalf("want 300 characters, got %d", len([]rune(got)))
	}
}

func TestBrowserStepErrorsAreScrubbedBeforeSending(t *testing.T) {
	in := []byte(`[{"step":"login","state":"failed","ms":12,"error":"\u001b[31mfailed\u001b[39m with Authorization: Bearer abcdefghijklmnop\nCall log"}]`)
	out := string(scrubLiveErrors(in))
	if strings.Contains(out, "abcdefghijklmnop") || strings.Contains(out, "Call log") || strings.Contains(out, "\\u001b") {
		t.Fatalf("not scrubbed: %s", out)
	}
	if plain := []byte(`[{"step":"a","state":"done","ms":1}]`); string(scrubLiveErrors(plain)) != string(plain) {
		t.Fatal("steps without errors are sent as they are")
	}
}

func TestCleanFailureKeepsNoSecrets(t *testing.T) {
	f := cleanFailure(&browserFailure{
		Step:   "Sign in",
		Detail: "\x1b[31mexpect(locator).toHaveText(expected) failed\x1b[39m\n\nLocator: getByTestId('user')\nExpected string: \"hunter2-pass\"\nReceived string: \"Authorization: Bearer abcdefghijklmnop\"",
		URL:    "https://shop.example.com/login",
	}, []string{"hunter2-pass"})
	if f == nil || f.Step != "Sign in" || f.URL != "https://shop.example.com/login" {
		t.Fatalf("unexpected %+v", f)
	}
	for _, bad := range []string{"\x1b[", "hunter2-pass", "abcdefghijklmnop"} {
		if strings.Contains(f.Detail, bad) {
			t.Fatalf("detail keeps %q: %s", bad, f.Detail)
		}
	}
	if !strings.Contains(f.Detail, "Locator: getByTestId('user')") {
		t.Fatalf("detail lost the locator: %s", f.Detail)
	}
	if cleanFailure(&browserFailure{}, nil) != nil || cleanFailure(nil, nil) != nil {
		t.Fatal("an empty failure is not kept")
	}
	long := cleanFailure(&browserFailure{Detail: strings.Repeat("x\n", 100)}, nil)
	if strings.Count(long.Detail, "\n") >= 30 {
		t.Fatal("the detail is bounded in lines")
	}
}

func TestBudgetsEnvKeepsKnownNumbers(t *testing.T) {
	got := budgetsEnv(map[string]any{"budgets": map[string]any{"page_kb": 2048.0, "js_kb": 300, "requests": " 80 ", "perf_score": -1.0, "bogus": 1.0, "a11y_issues": "x"}})
	if got != `{"js_kb":300,"page_kb":2048,"requests":80}` {
		t.Fatalf("budgets: %s", got)
	}
	if budgetsEnv(map[string]any{}) != "" || budgetsEnv(map[string]any{"budgets": "big"}) != "" {
		t.Fatal("no budgets means no setting")
	}
}
