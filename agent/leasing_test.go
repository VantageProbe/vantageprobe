package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// recordingCP answers an agent's calls and writes down what it was asked, so a test can say what the agent did.
type recordingCP struct {
	mu    sync.Mutex
	calls []string // "METHOD path?query"
	jobs  []Job
	srv   *httptest.Server
}

func newRecordingCP(t *testing.T, jobs ...Job) *recordingCP {
	r := &recordingCP{jobs: jobs}
	r.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		r.calls = append(r.calls, req.Method+" "+req.URL.RequestURI())
		var j *Job
		if strings.HasPrefix(req.URL.Path, "/api/v1/agent/jobs/next") && len(r.jobs) > 0 {
			j, r.jobs = &r.jobs[0], r.jobs[1:]
		}
		r.mu.Unlock()
		switch {
		case j != nil:
			json.NewEncoder(w).Encode(j)
		case strings.HasPrefix(req.URL.Path, "/api/v1/agent/jobs/next"):
			time.Sleep(50 * time.Millisecond)
			w.WriteHeader(http.StatusNoContent)
		default:
			w.Write([]byte("{}"))
		}
	}))
	t.Cleanup(r.srv.Close)
	return r
}

func (r *recordingCP) saw(prefix string) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []string
	for _, c := range r.calls {
		if strings.HasPrefix(c, prefix) {
			out = append(out, c)
		}
	}
	return out
}

func untilTrue(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestStartReleasesLeasesAProcessBeforeLeftBehind(t *testing.T) {
	cp := newRecordingCP(t)
	a := newTestAgent(t, cp.srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Run(ctx); close(done) }()
	untilTrue(t, "release-all", func() bool { return len(cp.saw("POST /api/v1/agent/jobs/release-all")) > 0 })
	cancel()
	<-done
	// and it asks before it polls: a lease from the old process must not be mistaken for work this one is doing
	first := ""
	cp.mu.Lock()
	for _, c := range cp.calls {
		if strings.Contains(c, "/jobs/") {
			first = c
			break
		}
	}
	cp.mu.Unlock()
	if !strings.Contains(first, "release-all") {
		t.Fatalf("the first job call was %q, want release-all", first)
	}
}

func TestAgentOnlyAsksForWhatItCanStart(t *testing.T) {
	cp := newRecordingCP(t)
	a := newTestAgent(t, cp.srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// the one browser slot is taken: browser tests are held back
	a.browserSem <- struct{}{}
	go a.Run(ctx)
	untilTrue(t, "a poll with the browser slot taken", func() bool { return len(cp.saw("GET /api/v1/agent/jobs/next?wait=3&browser=0")) > 0 })
	<-a.browserSem

	// every other slot is taken: only browser tests are wanted
	for i := 0; i < cap(a.otherSem); i++ {
		a.otherSem <- struct{}{}
	}
	untilTrue(t, "a poll with the other slots taken", func() bool { return len(cp.saw("GET /api/v1/agent/jobs/next?wait=3&only=browser")) > 0 })

	// nothing can start: it does not poll at all
	a.browserSem <- struct{}{}
	time.Sleep(200 * time.Millisecond) // let a poll that was already under way finish
	cp.mu.Lock()
	n := len(cp.calls)
	cp.mu.Unlock()
	time.Sleep(700 * time.Millisecond)
	cp.mu.Lock()
	after := cp.calls[n:]
	cp.mu.Unlock()
	for _, c := range after {
		if strings.Contains(c, "/jobs/next") {
			t.Fatalf("polled with every slot taken: %v", after)
		}
	}
}

func TestInterruptedJobIsGivenBackNotReported(t *testing.T) {
	hang := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-hang }))
	defer slow.Close()
	defer close(hang)
	cp := newRecordingCP(t, Job{JobID: 91, Check: Check{Slug: "slow", Type: "http", Target: slow.URL, TimeoutSeconds: 30}})
	a := newTestAgent(t, cp.srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Run(ctx); close(done) }()
	untilTrue(t, "the job to be taken", func() bool { return len(a.otherSem) > 0 })
	cancel() // the agent is stopped while it runs
	<-done
	if got := cp.saw("POST /api/v1/agent/jobs/91/release"); len(got) != 1 {
		t.Fatalf("expected one release of job 91, got %v", cp.saw("POST"))
	}
	if got := cp.saw("POST /api/v1/agent/results"); len(got) != 0 {
		t.Fatalf("an interrupted run must not be reported as a result: %v", got)
	}
}
