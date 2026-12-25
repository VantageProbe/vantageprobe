package main

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// office is a control plane without a network in between, so that a test can live in virtual time: an outage of a day takes no time, and
// everything happens exactly when it should.
type office struct {
	began time.Time

	mu       sync.Mutex
	heard    []letter
	taken    map[int64]time.Duration // when each result was taken for the first time
	added    map[int64]time.Duration // and the last addition to it
	twice    int                     // results it had already
	evidence map[int64]string
	answer   func(l letter) (*http.Response, error) // in place of the usual one, unless it returns nothing
	verdict  func(job int64) *verdict               // the same for a single result
}

// letter is a request as it arrived.
type letter struct {
	at      time.Duration // since the test began
	path    string        // without the part that all have
	jobs    []int64       // whose results it holds
	adds    int           // how many of those are additions
	body    string
	gzipped bool
	ctx     context.Context
}

func (l letter) has(job int64) bool { return slices.Contains(l.jobs, job) }

// withOffice runs a test in virtual time, with an agent that sends its results and evidence to an office.
func withOffice(t *testing.T, test func(t *testing.T, a *Agent, cp *office)) {
	synctest.Test(t, func(t *testing.T) {
		cp := &office{began: time.Now(), taken: map[int64]time.Duration{}, added: map[int64]time.Duration{}, evidence: map[int64]string{}}
		a := cp.agent(t.TempDir())
		stop := a.startSending(t.Context())
		test(t, a, cp)
		stop()
	})
}

// agent returns an agent of this office whose spool is dir.
func (o *office) agent(dir string) *Agent {
	a := &Agent{controlURL: "http://office.test", token: "tok", hostname: "test", spoolDir: dir, work: newWork(), archives: make(chan struct{}, 1),
		api: &http.Client{Transport: o, Timeout: 30 * time.Second}}
	a.out = newOutbox(dir, a.work)
	a.noDirectUntil.Store(math.MaxInt64) // there is no object store
	return a
}

// startSending starts what sends results and evidence. What it returns has that stop, and waits until it has.
func (a *Agent) startSending(ctx context.Context) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	var both sync.WaitGroup
	both.Go(func() { a.sendLoop(ctx) })
	both.Go(func() { a.evidenceLoop(ctx) })
	return func() { cancel(); both.Wait() }
}

func (o *office) RoundTrip(r *http.Request) (*http.Response, error) {
	l := letter{at: time.Since(o.began), path: strings.TrimPrefix(r.URL.Path, "/api/v1/agent"), gzipped: r.Header.Get("Content-Encoding") == "gzip", ctx: r.Context()}
	if r.Body != nil {
		var body io.Reader = r.Body
		if l.gzipped {
			body, _ = gzip.NewReader(r.Body)
		}
		b, err := io.ReadAll(body)
		if err != nil {
			return nil, err
		}
		l.body = string(b)
	}
	if l.path == "/results/batch" {
		var in struct {
			Results []struct {
				JobID int64           `json:"job_id"`
				Adds  json.RawMessage `json:"adds"`
			}
		}
		if err := json.Unmarshal([]byte(l.body), &in); err != nil || in.Results == nil {
			return says(400, `{"error":"results must be a list"}`)
		}
		for _, r := range in.Results {
			if l.jobs = append(l.jobs, r.JobID); r.Adds != nil {
				l.adds++
			}
		}
	}
	o.mu.Lock()
	o.heard = append(o.heard, l)
	answer := o.answer
	o.mu.Unlock()
	if answer != nil {
		if resp, err := answer(l); resp != nil || err != nil {
			return resp, err
		}
	}
	return o.usual(l)
}

func (o *office) usual(l letter) (*http.Response, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	switch {
	case l.path == "/results/batch":
		out := make([]verdict, len(l.jobs))
		for i, job := range l.jobs {
			if o.verdict != nil {
				if v := o.verdict(job); v != nil {
					out[i] = *v
					continue
				}
			}
			out[i].Status = "ok"
			if l.adds > 0 {
				if _, here := o.taken[job]; !here {
					out[i] = verdict{Status: "invalid", Error: "its run was not reported"}
				} else {
					o.added[job] = l.at
				}
				continue
			}
			if _, again := o.taken[job]; again {
				o.twice++
			} else {
				o.taken[job] = l.at
			}
		}
		b, _ := json.Marshal(map[string]any{"results": out})
		return says(200, string(b))
	case strings.HasSuffix(l.path, "/artifacts"):
		job, _ := whose(strings.Split(l.path, "/")[2])
		if _, here := o.taken[job]; !here {
			return says(404, `{"error":"run not found (post the result first)"}`)
		}
		o.evidence[job] = l.body
	}
	return says(200, `{}`)
}

// set changes what the office does. Nil has it do the usual.
func (o *office) set(answer func(l letter) (*http.Response, error)) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.answer = answer
}

func (o *office) judge(verdict func(job int64) *verdict) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.verdict = verdict
}

// all are the requests so far, and letters those to one address.
func (o *office) all() []letter {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.Clone(o.heard)
}

func (o *office) letters(path string) []letter {
	return slices.DeleteFunc(o.all(), func(l letter) bool { return l.path != path })
}

// has are the jobs whose results it has taken.
func (o *office) has() map[int64]time.Duration {
	o.mu.Lock()
	defer o.mu.Unlock()
	return maps.Clone(o.taken)
}

func (o *office) archives() map[int64]string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return maps.Clone(o.evidence)
}

func says(code int, body string, headers ...string) (*http.Response, error) {
	h := http.Header{}
	for pair := range slices.Chunk(headers, 2) {
		h.Set(pair[0], pair[1])
	}
	return &http.Response{StatusCode: code, Header: h, Body: io.NopCloser(strings.NewReader(body)), ProtoMajor: 1, ProtoMinor: 1}, nil
}

var (
	errCut   error = &net.OpError{Op: "read", Net: "tcp", Err: syscall.ECONNRESET}
	errNoWay error = &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNREFUSED}
)

// finished has the agent deliver the results of these jobs, as checks do that end at this moment.
func (a *Agent) finished(t *testing.T, jobs ...int64) {
	for _, job := range jobs {
		go a.deliver(t.Context(), Result{JobID: job, Status: "passed", StartedAt: time.Now()}, "")
	}
	synctest.Wait()
}

func upTo(from, to int64) (out []int64) {
	for ; from <= to; from++ {
		out = append(out, from)
	}
	return out
}

// inSpool are the names of the files in the spool with this extension.
func (a *Agent) inSpool(ext string) (names []string) {
	for _, f := range glob(a.spoolDir, "*"+ext) {
		names = append(names, filepath.Base(f))
	}
	return names
}

// archive makes a file that stands for the evidence of a run.
func archive(t *testing.T, content string) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "evidence.tar.gz")
	if err := os.WriteFile(f, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return f
}
