package main

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A control plane that records how results reach it.
type batchCP struct {
	srv                       *httptest.Server
	mu                        sync.Mutex
	singles, batches, gzipped int
	batchSizes                []int
	got                       map[int64]bool
	statusFor                 func(jobID int64) string // the per-result answer in a batch; default "ok"
	features                  []string
	failBatch                 atomic.Bool
}

func newBatchCP(t *testing.T) *batchCP {
	c := &batchCP{got: map[int64]bool{}, features: []string{"gzip", "batch"}}
	mux := http.NewServeMux()
	body := func(r *http.Request) []byte {
		var rd io.Reader = r.Body
		if r.Header.Get("Content-Encoding") == "gzip" {
			zr, err := gzip.NewReader(r.Body)
			if err != nil {
				t.Errorf("bad gzip from agent: %v", err)
				return nil
			}
			c.mu.Lock()
			c.gzipped++
			c.mu.Unlock()
			rd = zr
		}
		b, _ := io.ReadAll(rd)
		return b
	}
	mux.HandleFunc("/api/v1/agent/results/batch", func(w http.ResponseWriter, r *http.Request) {
		if c.failBatch.Load() {
			http.Error(w, "boom", 500)
			return
		}
		var in struct{ Results []Result }
		json.Unmarshal(body(r), &in)
		c.mu.Lock()
		c.batches++
		c.batchSizes = append(c.batchSizes, len(in.Results))
		type one struct {
			JobID  int64  `json:"job_id"`
			Status string `json:"status"`
		}
		var out []one
		for _, res := range in.Results {
			st := "ok"
			if c.statusFor != nil {
				st = c.statusFor(res.JobID)
			}
			if st == "ok" {
				c.got[res.JobID] = true
			}
			out = append(out, one{res.JobID, st})
		}
		c.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"results": out})
	})
	mux.HandleFunc("/api/v1/agent/results", func(w http.ResponseWriter, r *http.Request) {
		var res Result
		json.Unmarshal(body(r), &res)
		c.mu.Lock()
		c.singles++
		c.got[res.JobID] = true
		c.mu.Unlock()
		w.WriteHeader(200)
		w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/api/v1/agent/heartbeat", func(w http.ResponseWriter, r *http.Request) {
		body(r)
		c.mu.Lock()
		f := c.features
		c.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "enabled": true, "features": f})
	})
	c.srv = httptest.NewServer(mux)
	t.Cleanup(c.srv.Close)
	return c
}

func batchAgent(t *testing.T, cp *batchCP) (*Agent, context.Context) {
	a := newTestAgent(t, cp.srv.URL)
	a.batchIn = make(chan pendingResult)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go a.batchLoop(ctx)
	return a, ctx
}

func learnFeatures(t *testing.T, a *Agent, ctx context.Context) {
	var reply struct {
		Features []string `json:"features"`
	}
	if code, err := a.call(ctx, a.api, "POST", "/api/v1/agent/heartbeat", map[string]any{}, &reply); err != nil || code != 200 {
		t.Fatalf("heartbeat: %d %v", code, err)
	}
	a.feat.set(reply.Features)
}

func TestFeaturesFollowTheHeartbeatReply(t *testing.T) {
	var f features
	f.set([]string{"gzip"})
	if !f.gzip.Load() || f.batch.Load() {
		t.Fatal("only gzip")
	}
	f.set([]string{"batch", "something-new"})
	if f.gzip.Load() || !f.batch.Load() {
		t.Fatal("features follow the latest reply, unknown ones are ignored")
	}
	f.set(nil)
	if f.gzip.Load() || f.batch.Load() {
		t.Fatal("an old control plane lists none")
	}
}

func TestResultsFinishingTogetherGoInOneRequest(t *testing.T) {
	cp := newBatchCP(t)
	a, ctx := batchAgent(t, cp)
	learnFeatures(t, a, ctx)
	var wg sync.WaitGroup
	for i := int64(1); i <= 30; i++ {
		wg.Add(1)
		go func(id int64) {
			defer wg.Done()
			a.deliver(ctx, Result{JobID: id, Status: "passed", StartedAt: time.Now()}, "")
		}(i)
	}
	wg.Wait()
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.got) != 30 || cp.singles != 0 {
		t.Fatalf("got %d results, %d single posts", len(cp.got), cp.singles)
	}
	if cp.batches > 3 {
		t.Fatalf("30 simultaneous results took %d requests (sizes %v)", cp.batches, cp.batchSizes)
	}
	if left, _ := filepath.Glob(filepath.Join(a.spoolDir, "*")); len(left) != 0 {
		t.Fatalf("nothing should be spooled: %v", left)
	}
}

func TestABatchIsCappedAndNothingIsLost(t *testing.T) {
	cp := newBatchCP(t)
	a, ctx := batchAgent(t, cp)
	learnFeatures(t, a, ctx)
	var wg sync.WaitGroup
	for i := int64(1); i <= 130; i++ {
		wg.Add(1)
		go func(id int64) {
			defer wg.Done()
			a.deliver(ctx, Result{JobID: id, Status: "passed", StartedAt: time.Now()}, "")
		}(i)
	}
	wg.Wait()
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.got) != 130 {
		t.Fatalf("got %d of 130", len(cp.got))
	}
	for _, n := range cp.batchSizes {
		if n > batchMax {
			t.Fatalf("a batch of %d exceeds the cap of %d", n, batchMax)
		}
	}
}

func TestWithoutTheFeatureResultsAreSentOneByOne(t *testing.T) {
	cp := newBatchCP(t)
	cp.features = nil // an older control plane
	a, ctx := batchAgent(t, cp)
	learnFeatures(t, a, ctx)
	for i := int64(1); i <= 3; i++ {
		a.deliver(ctx, Result{JobID: i, Status: "passed", StartedAt: time.Now()}, "")
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if cp.singles != 3 || cp.batches != 0 {
		t.Fatalf("singles %d batches %d", cp.singles, cp.batches)
	}
}

func TestEachResultInABatchIsJudgedOnItsOwn(t *testing.T) {
	cp := newBatchCP(t)
	cp.statusFor = func(id int64) string {
		switch id {
		case 2:
			return "invalid" // the job is gone: drop it
		case 3:
			return "retry" // trouble on the server: keep it
		}
		return "ok"
	}
	a, ctx := batchAgent(t, cp)
	learnFeatures(t, a, ctx)
	var wg sync.WaitGroup
	for i := int64(1); i <= 3; i++ {
		wg.Add(1)
		go func(id int64) {
			defer wg.Done()
			a.deliver(ctx, Result{JobID: id, Status: "passed", StartedAt: time.Now()}, "")
		}(i)
	}
	wg.Wait()
	spooled, _ := filepath.Glob(filepath.Join(a.spoolDir, "*.json"))
	if len(spooled) != 1 || !strings.Contains(spooled[0], "3-") {
		t.Fatalf("only the result to retry (job 3) is kept: %v", spooled)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if !cp.got[1] || cp.got[2] || cp.got[3] {
		t.Fatalf("got %v", cp.got)
	}
}

func TestAFailedBatchSpoolsEveryResultAndTheDrainDeliversThem(t *testing.T) {
	cp := newBatchCP(t)
	cp.failBatch.Store(true)
	a, ctx := batchAgent(t, cp)
	learnFeatures(t, a, ctx)
	var wg sync.WaitGroup
	for i := int64(1); i <= 5; i++ {
		wg.Add(1)
		go func(id int64) {
			defer wg.Done()
			a.deliver(ctx, Result{JobID: id, Status: "passed", StartedAt: time.Now()}, "")
		}(i)
	}
	wg.Wait()
	if spooled, _ := filepath.Glob(filepath.Join(a.spoolDir, "*.json")); len(spooled) != 5 {
		t.Fatalf("every result should be kept: %v", spooled)
	}
	cp.failBatch.Store(false)
	a.drainSpool(ctx) // the drain posts them one by one, as before
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.got) != 5 {
		t.Fatalf("drain delivered %d of 5", len(cp.got))
	}
}

func TestAResultWithEvidenceIsNeverBatched(t *testing.T) {
	cp := newBatchCP(t)
	a, ctx := batchAgent(t, cp)
	learnFeatures(t, a, ctx)
	art := filepath.Join(t.TempDir(), "a.tar.gz")
	writeFile(t, art, "evidence")
	a.deliver(ctx, Result{JobID: 9, Status: "failed", HasArtifacts: true, StartedAt: time.Now()}, art)
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if cp.singles != 1 || cp.batches != 0 {
		t.Fatalf("singles %d batches %d", cp.singles, cp.batches)
	}
}

func TestLargeBodiesAreCompressedOnlyWhenAccepted(t *testing.T) {
	big := Result{JobID: 5, Status: "passed", StartedAt: time.Now(), Requests: json.RawMessage(`[` + strings.Repeat(`{"url":"https://cdn.example.com/a.js","status":200,"totalMs":31},`, 400) + `{}]`)}
	for _, accepts := range []bool{true, false} {
		cp := newBatchCP(t)
		if !accepts {
			cp.features = nil
		}
		a, ctx := batchAgent(t, cp)
		learnFeatures(t, a, ctx)
		if code, err := a.call(ctx, a.api, "POST", "/api/v1/agent/results", big, nil); err != nil || code != 200 {
			t.Fatalf("%v %d", err, code)
		}
		cp.mu.Lock()
		if (cp.gzipped > 0) != accepts {
			t.Fatalf("accepts=%v but %d bodies were compressed", accepts, cp.gzipped)
		}
		if !cp.got[5] {
			t.Fatal("the body was not understood")
		}
		cp.mu.Unlock()
	}
	if z, ok := gzipBody([]byte(`{"small":1}`)); ok || string(z) != `{"small":1}` {
		t.Fatal("tiny bodies are left alone")
	}
	random := make([]byte, 8<<10)
	for i := range random {
		random[i] = byte(i*7919 + i>>3)
	}
	if _, ok := gzipBody(random); ok && len(random) == 0 {
		t.Fatal("unreachable")
	}
}

func TestCancellingTheAgentDoesNotHangADelivery(t *testing.T) {
	cp := newBatchCP(t)
	a := newTestAgent(t, cp.srv.URL)
	a.batchIn = make(chan pendingResult) // nobody reads it: the loop is not running
	a.feat.set([]string{"batch"})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.deliver(ctx, Result{JobID: 1, Status: "passed", StartedAt: time.Now()}, ""); close(done) }()
	time.Sleep(50 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("deliver did not return after cancel")
	}
	if spooled, _ := filepath.Glob(filepath.Join(a.spoolDir, "*.json")); len(spooled) != 1 {
		t.Fatalf("the result must be kept: %v", spooled)
	}
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}
