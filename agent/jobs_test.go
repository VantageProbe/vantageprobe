package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// jobsCP hands out jobs the way the control plane does: as many of each lane as the agent has room for, as soon as there are any.
type jobsCP struct {
	srv *httptest.Server

	mu       sync.Mutex
	queue    []Job
	asked    []asked  // every question, in order
	calls    []string // every other call: "POST /path"
	results  []Result
	features []string

	old     bool                                                     // one from before lanes
	instead func(n int, q asked, w http.ResponseWriter) bool         // answers question n in its place
	posting func(w http.ResponseWriter, r *http.Request) (done bool) // the same for a result
}

// asked is a question as it was heard. The way older agents put theirs, it stands for room for one job of any kind it names.
type asked struct {
	wanted
	text string
	old  bool
}

// browser tells the question about browser tests from the one about checks.
func (q asked) browser() bool { _, yes := q.Room[laneBrowser]; return yes }

func newJobsCP(t *testing.T, jobs ...Job) *jobsCP {
	c := &jobsCP{queue: jobs, features: []string{"lanes"}}
	c.srv = httptest.NewServer(http.HandlerFunc(c.serve))
	t.Cleanup(c.srv.Close)
	return c
}

func (c *jobsCP) serve(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/api/v1/agent/jobs/next":
		c.next(w, r)
		return
	case "/api/v1/agent/heartbeat":
		c.mu.Lock()
		defer c.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"features": c.features})
		return
	case "/api/v1/agent/results/batch":
		if c.posting != nil && c.posting(w, r) {
			return
		}
		got := takeResults(w, r)
		c.mu.Lock()
		c.results = append(c.results, got...)
		c.mu.Unlock()
		return
	}
	c.mu.Lock()
	c.calls = append(c.calls, r.Method+" "+strings.TrimPrefix(r.URL.Path, "/api/v1/agent"))
	c.mu.Unlock()
	w.Write([]byte("{}"))
}

func (c *jobsCP) next(w http.ResponseWriter, r *http.Request) {
	var q asked
	if r.Method == http.MethodGet {
		q.old, q.text = true, r.URL.RawQuery
		q.Wait, _ = strconv.Atoi(r.URL.Query().Get("wait"))
		q.Room = map[string]int{laneCheck: 1, laneManual: 1}
		if r.URL.Query().Get("only") == "browser" {
			q.Room = map[string]int{laneBrowser: 1}
		}
	} else {
		b, _ := io.ReadAll(r.Body)
		q.text = string(b)
		if err := json.Unmarshal(b, &q.wanted); err != nil {
			q.text = err.Error()
		}
	}
	c.mu.Lock()
	n := len(c.asked)
	c.asked = append(c.asked, q)
	c.mu.Unlock()
	if c.instead != nil && c.instead(n, q, w) {
		return
	}
	if c.old && !q.old {
		unknownRoute(w, r)
		return
	}
	for end := time.Now().Add(time.Duration(q.Wait) * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if got := c.pick(q); len(got) > 0 {
			if q.old {
				json.NewEncoder(w).Encode(got[0])
			} else {
				json.NewEncoder(w).Encode(map[string]any{"jobs": got})
			}
			return
		}
		if r.Context().Err() != nil || !time.Now().Before(end) {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
}

func (c *jobsCP) pick(q asked) (got []Job) {
	free := maps.Clone(q.Room)
	c.mu.Lock()
	defer c.mu.Unlock()
	var rest []Job
	for _, j := range c.queue {
		if free[j.lane()] > 0 && (!q.old || len(got) == 0) {
			free[j.lane()]--
			got = append(got, j)
		} else {
			rest = append(rest, j)
		}
	}
	c.queue = rest
	return got
}

func (c *jobsCP) add(jobs ...Job) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.queue = append(c.queue, jobs...)
}

// questions are those about checks, or those about browser tests.
func (c *jobsCP) questions(browser bool) (out []asked) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, q := range c.asked {
		if q.browser() == browser {
			out = append(out, q)
		}
	}
	return out
}

func (c *jobsCP) count(call string) (n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, x := range c.calls {
		if x == call {
			n++
		}
	}
	return n
}

func (c *jobsCP) reported() []Result {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.results)
}

// running starts the agent. stop has it stop, and waits until it has.
func running(t *testing.T, a *Agent) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Run(ctx); close(done) }()
	stop = sync.OnceFunc(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("the agent did not stop")
		}
	})
	t.Cleanup(stop)
	return stop
}

func untilTrue(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

// gate is a website that answers once it is told to, and says how many checks wait for it now.
type gate struct {
	url     string
	waiting atomic.Int32
	open    func()
}

func newGate(t *testing.T) *gate {
	opened := make(chan struct{})
	g := &gate{open: sync.OnceFunc(func() { close(opened) })}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.waiting.Add(1)
		defer g.waiting.Add(-1)
		select {
		case <-opened:
		case <-r.Context().Done():
		}
	}))
	g.url = srv.URL
	t.Cleanup(func() { g.open(); srv.Close() })
	return g
}

func (g *gate) job(id int64) Job {
	return Job{JobID: id, Check: Check{Slug: "gate", Type: "http", Target: g.url, TimeoutSeconds: 30}}
}

func (g *gate) jobs(from, n int64) (out []Job) {
	for i := range n {
		out = append(out, g.job(from+i))
	}
	return out
}

func shortJob(t *testing.T, id int64) Job {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return Job{JobID: id, Check: Check{Slug: "quick", Type: "tcp", Target: ln.Addr().String(), TimeoutSeconds: 5}}
}

func TestStartGivesBackWhatALastProcessHeldBeforeItAsksForAnything(t *testing.T) {
	cp := newJobsCP(t)
	var refused atomic.Int32
	inner := cp.srv.Config.Handler
	cp.srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/release-all") {
			if n := len(cp.questions(false)) + len(cp.questions(true)); n > 0 {
				t.Errorf("%d questions came before release-all", n)
			}
			if refused.Add(1) < 3 { // the control plane is not up yet
				panic(http.ErrAbortHandler)
			}
		}
		inner.ServeHTTP(w, r)
	})
	running(t, newTestAgent(t, cp.srv.URL))
	untilTrue(t, "both questions", func() bool { return len(cp.questions(false)) > 0 && len(cp.questions(true)) > 0 })
	if got := cp.count("POST /jobs/release-all"); got != 1 {
		t.Fatalf("release-all was accepted %d times, want once", got)
	}
}

func TestItSaysHowMuchItCouldStart(t *testing.T) {
	cp := newJobsCP(t)
	a := newTestAgent(t, cp.srv.URL)
	running(t, a)
	untilTrue(t, "both questions", func() bool { return len(cp.questions(false)) > 0 && len(cp.questions(true)) > 0 })
	if got, want := cp.questions(false)[0].text, `{"wait":25,"room":{"check":5,"manual":2}}`; got != want {
		t.Errorf("the question about checks was %s, want %s", got, want)
	}
	if got, want := cp.questions(true)[0].text, `{"wait":25,"room":{"browser":1}}`; got != want {
		t.Errorf("the question about browser tests was %s, want %s", got, want)
	}
}

func TestEverythingInAnAnswerRunsAtOnce(t *testing.T) {
	g := newGate(t)
	cp := newJobsCP(t, g.jobs(1, 8)...)
	a := newTestAgent(t, cp.srv.URL)
	running(t, a)
	untilTrue(t, "all five slots at work", func() bool { return g.waiting.Load() == 5 })
	if q := cp.questions(false)[0]; q.Room[laneCheck] != 5 {
		t.Fatalf("the first question was %s, want room for 5 checks", q.text)
	}
	time.Sleep(300 * time.Millisecond)
	if n := g.waiting.Load(); n != 5 {
		t.Fatalf("%d checks run at a time, want 5", n)
	}
	g.open()
	untilTrue(t, "all eight results", func() bool { return len(cp.reported()) == 8 })
	seen := map[int64]int{}
	for _, r := range cp.reported() {
		seen[r.JobID]++
		if r.Status != "passed" {
			t.Errorf("job %d: %s (%s)", r.JobID, r.Status, r.Error)
		}
	}
	if len(seen) != 8 {
		t.Fatalf("results of %d jobs, want 8: %v", len(seen), seen)
	}
}

func TestBrowserTestsAndChecksDoNotWaitForEachOther(t *testing.T) {
	g := newGate(t)
	cp := newJobsCP(t)
	a := newTestAgent(t, cp.srv.URL)
	a.browserSem <- struct{}{} // a browser test is running
	running(t, a)
	untilTrue(t, "a question about checks", func() bool { return len(cp.questions(false)) > 0 })
	cp.add(shortJob(t, 1))
	untilTrue(t, "a check beside the browser test", func() bool { return len(cp.reported()) == 1 })
	time.Sleep(200 * time.Millisecond)
	if q := cp.questions(true); len(q) != 0 {
		t.Fatalf("it asked for a browser test it had no slot for: %v", q)
	}
	for _, q := range cp.questions(false) {
		if q.Wait != 25 {
			t.Errorf("it asked more often because a browser was busy: %s", q.text)
		}
	}

	// the checks are all busy, and the browser is free
	cp.add(g.jobs(10, 5)...)
	untilTrue(t, "all slots at work", func() bool { return g.waiting.Load() == 5 })
	a.leave(laneBrowser)
	untilTrue(t, "a question about browser tests, at once", func() bool { return len(cp.questions(true)) == 1 })
}

func TestATestSomebodyStartedDoesNotWaitForAFullAgent(t *testing.T) {
	g := newGate(t)
	cp := newJobsCP(t, g.jobs(1, 9)...)
	a := newTestAgent(t, cp.srv.URL)
	running(t, a)
	untilTrue(t, "all slots at work", func() bool { return g.waiting.Load() == 5 })
	byHand := shortJob(t, 50)
	byHand.Manual = true
	cp.add(byHand)
	untilTrue(t, "its result", func() bool { return len(cp.reported()) == 1 })
	if got := cp.reported()[0].JobID; got != 50 {
		t.Fatalf("job %d was first, want 50", got)
	}
	if n := g.waiting.Load(); n != 5 {
		t.Fatalf("%d scheduled checks run, want 5", n)
	}
	asked := cp.questions(false)
	last := asked[len(asked)-1]
	if last.Room[laneCheck] != 0 || last.Wait != 0 {
		t.Errorf("with every check slot taken it looks for tests by hand only, and does not wait: %s", last.text)
	}
	if n := len(asked); n > 20 {
		t.Errorf("a full agent asked %d times in a second or two", n)
	}
}

func TestAControlPlaneFromBeforeLanes(t *testing.T) {
	g := newGate(t)
	cp := newJobsCP(t, g.jobs(1, 7)...)
	cp.old, cp.features = true, nil
	byHand := shortJob(t, 50)
	byHand.Manual = true
	a := newTestAgent(t, cp.srv.URL)
	running(t, a)
	untilTrue(t, "all five slots at work", func() bool { return g.waiting.Load() == 5 })
	time.Sleep(400 * time.Millisecond)
	cp.mu.Lock()
	left := len(cp.queue)
	cp.mu.Unlock()
	if left != 2 {
		t.Fatalf("%d jobs are left at the control plane, want 2: a full agent must not take more", left)
	}
	g.open()
	cp.add(byHand)
	untilTrue(t, "all eight results", func() bool { return len(cp.reported()) == 8 })
	for browser, want := range map[bool]string{false: "wait=25&browser=0", true: "wait=25&only=browser"} {
		n := 0
		for _, q := range cp.questions(browser) {
			if !q.old {
				n++
			} else if q.text != want {
				t.Errorf("asked with %s, want %s", q.text, want)
			}
		}
		if n > 1 {
			t.Errorf("it asked %d times in a way that control plane does not know, want once at most", n)
		}
	}
}

func TestAJobInALostAnswerIsAskedForAgain(t *testing.T) {
	for how, lose := range map[string]func(w http.ResponseWriter){
		"halfway through the answer": func(w http.ResponseWriter) {
			w.Header().Set("Content-Length", "500")
			io.WriteString(w, `{"jobs":[{"job_id":9,"check":{"slug":"los`)
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		},
		// Go sends a GET again by itself when this happens on a connection it has used before
		"before the answer": func(w http.ResponseWriter) {
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				conn.Close()
			}
		},
	} {
		t.Run(how, func(t *testing.T) {
			g := newGate(t)
			cp := newJobsCP(t, g.jobs(7, 2)...)
			var lost atomic.Int32 // which question about checks it was
			cp.instead = func(_ int, q asked, w http.ResponseWriter) bool {
				if q.browser() || g.waiting.Load() != 2 || !lost.CompareAndSwap(0, int32(len(cp.questions(false)))) {
					return false
				}
				lose(w) // it has handed out a job, and the connection breaks
				return true
			}
			a := newTestAgent(t, cp.srv.URL)
			running(t, a)
			untilTrue(t, "the question after the lost one", func() bool { n := lost.Load(); return n > 0 && len(cp.questions(false)) > int(n) })
			if got, want := cp.questions(false)[lost.Load()].text, `{"wait":25,"room":{"check":3,"manual":2},"lost":["check","manual"],"held":[7,8]}`; got != want {
				t.Fatalf("it says %s, want %s", got, want)
			}
			cp.add(shortJob(t, 9)) // which the control plane then hands out again
			untilTrue(t, "the lost job's result", func() bool { return len(cp.reported()) == 1 })
			g.open()
			untilTrue(t, "the other results", func() bool { return len(cp.reported()) == 3 })
			last := func() asked { qs := cp.questions(false); return qs[len(qs)-1] }
			untilTrue(t, "a question after those", func() bool { return last().Room[laneCheck] == 5 })
			if q := last(); q.Lost != nil {
				t.Errorf("an answer has arrived since, and it still says one was lost: %s", q.text)
			}
			for _, q := range cp.questions(true) {
				if q.Lost != nil {
					t.Errorf("the other question was answered all along: %s", q.text)
				}
			}
		})
	}
}

func TestAResultOnDiskCountsAsHeld(t *testing.T) {
	w := newWork()
	w.take(5, laneCheck)
	w.take(6, laneManual)
	w.take(7, laneBrowser)
	w.record("rec-1", true)
	w.spooled(5)
	w.ran(5)
	w.ran(6)
	says := func(lanes ...string) string {
		var q wanted
		q.afterLost(lanes, w)
		b, _ := json.Marshal(q)
		return strings.TrimPrefix(string(b), `{"wait":0,"room":null,`)
	}
	if got, want := says(laneCheck, laneManual), `"lost":["check","manual"],"held":[5],"recordings":["rec-1"]}`; got != want {
		t.Errorf("it says %s, want %s", got, want)
	}
	if got, want := says(laneBrowser), `"lost":["browser"],"held":[7],"recordings":["rec-1"]}`; got != want {
		t.Errorf("it says %s, want %s", got, want)
	}
	w.sent(5)
	w.record("rec-1", false)
	if got, want := says(laneCheck, laneManual), `"lost":["check","manual"]}`; got != want {
		t.Errorf("it says %s, want %s", got, want)
	}
	for id := range int64(maxHeld + 1) {
		w.take(100+id, laneCheck)
	}
	var q wanted
	if q.afterLost([]string{laneCheck}, w); q.Lost != nil || q.Held != nil {
		t.Errorf("a list too long for a question is left out, not cut short: %d jobs", len(q.Held))
	}
}

func TestItLeavesABusyControlPlaneAlone(t *testing.T) {
	cp := newJobsCP(t)
	var at []time.Time
	var mu sync.Mutex
	cp.instead = func(_ int, q asked, w http.ResponseWriter) bool {
		if q.browser() {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		if at = append(at, time.Now()); len(at) == 1 {
			w.Header().Set("Retry-After", "3")
			w.WriteHeader(http.StatusServiceUnavailable)
			io.WriteString(w, `{"error":"too busy"}`)
			return true
		}
		return false
	}
	running(t, newTestAgent(t, cp.srv.URL))
	untilTrue(t, "a second question", func() bool { mu.Lock(); defer mu.Unlock(); return len(at) > 1 })
	if d := at[1].Sub(at[0]); d < 3*time.Second || d > 5*time.Second {
		t.Errorf("it came back after %s, want 3 seconds and a little", d)
	}
}

func TestQuestionsWaitLongerEachTimeTheyFail(t *testing.T) {
	q := &question{put: time.Now()}
	var waits []time.Duration
	for range 9 {
		q.failed(cpAnswer{})
		waits = append(waits, q.backoff)
		if q.pause < q.backoff/2 || q.pause > q.backoff*3/2 {
			t.Errorf("a pause of %s for a backoff of %s", q.pause, q.backoff)
		}
	}
	want := []time.Duration{250 * milli, 500 * milli, time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second, 30 * time.Second}
	if !slices.Equal(waits, want) {
		t.Errorf("waited %s, want %s", waits, want)
	}
	q.put = time.Now().Add(-20 * time.Second) // heard, and cut off by a proxy after 20 seconds
	if q.failed(cpAnswer{}); q.backoff != minBackoff {
		t.Errorf("it was answered until then, so the next one can go soon: %s", q.backoff)
	}
}

func TestAnAnswerThatCannotBeReadDoesNotStopTheRest(t *testing.T) {
	cp := newJobsCP(t)
	good := shortJob(t, 2)
	var once atomic.Bool
	cp.instead = func(_ int, q asked, w http.ResponseWriter) bool {
		if q.browser() || once.Swap(true) {
			return false
		}
		b, _ := json.Marshal(good)
		fmt.Fprintf(w, `{"jobs":[{"job_id":1,"check":{"slug":"new","type":"http","timeout_seconds":"thirty"}},%s]}`, b)
		return true
	}
	running(t, newTestAgent(t, cp.srv.URL))
	untilTrue(t, "both results", func() bool { return len(cp.reported()) == 2 })
	for _, r := range cp.reported() {
		switch {
		case r.JobID == 1 && (r.Status != "failed" || !strings.Contains(r.Error, "cannot read the check")):
			t.Errorf("job 1: %s %q, want a failure that says why", r.Status, r.Error)
		case r.JobID == 2 && r.Status != "passed":
			t.Errorf("job 2: %s %q", r.Status, r.Error)
		}
	}
}

func TestASlowControlPlaneDoesNotKeepSlotsTaken(t *testing.T) {
	cp := newJobsCP(t)
	slow := make(chan struct{})
	t.Cleanup(sync.OnceFunc(func() { close(slow) }))
	cp.posting = func(http.ResponseWriter, *http.Request) bool {
		<-slow
		return false
	}
	a := newTestAgent(t, cp.srv.URL)
	a.api = &http.Client{Timeout: 20 * time.Second}
	for i := range int64(12) {
		cp.add(shortJob(t, i+1))
	}
	running(t, a)
	untilTrue(t, "twelve checks run on five slots while no result has been taken", func() bool {
		a.out.mu.Lock()
		defer a.out.mu.Unlock()
		return len(a.out.parcels) == 12
	})
}

func TestItAsksForWorkEvenIfNobodyHearsThatItHasJustStarted(t *testing.T) {
	for name, tc := range map[string]struct {
		answer func() (*http.Response, error)
		waits  bool // for the control plane, which has to come back before there is any work
	}{
		"a firewall that dislikes it":     {func() (*http.Response, error) { return says(403, "<h1>Blocked</h1>") }, false},
		"a control plane that is away":    {func() (*http.Response, error) { return nil, errNoWay }, true},
		"a proxy with nothing behind it":  {func() (*http.Response, error) { return says(502, "<h1>Bad Gateway</h1>") }, true},
		"a control plane that has failed": {func() (*http.Response, error) { return says(500, `{"error":"internal error"}`) }, false},
		"one that does not know this":     {func() (*http.Response, error) { return says(404, `{"error":"Not Found"}`) }, false},
	} {
		t.Run(name, func(t *testing.T) {
			withOffice(t, func(t *testing.T, a *Agent, cp *office) {
				cp.set(func(letter) (*http.Response, error) { return tc.answer() })
				said := make(chan struct{})
				go func() { a.releaseAll(t.Context()); close(said) }()
				time.Sleep(2 * time.Minute)
				select {
				case <-said:
					if tc.waits {
						t.Error("it went on without the control plane")
					}
				default:
					if !tc.waits {
						t.Error("it still has not asked for work after two minutes")
					}
				}
				cp.set(nil)
				<-said
			})
		})
	}
}

func TestStoppingGivesBackWhatItDidNotFinish(t *testing.T) {
	g := newGate(t)
	cp := newJobsCP(t)
	a := newTestAgent(t, cp.srv.URL)
	var once atomic.Bool
	cp.instead = func(_ int, q asked, w http.ResponseWriter) bool {
		if q.browser() || once.Swap(true) {
			return false
		}
		json.NewEncoder(w).Encode(map[string]any{"jobs": g.jobs(1, 7)}) // two more than it asked for
		return true
	}
	stop := running(t, a)
	untilTrue(t, "all slots at work", func() bool { return g.waiting.Load() == 5 })
	if n := a.room(laneCheck); n != 0 {
		t.Errorf("room for %d more, with two waiting", n)
	}
	stop()
	for id := range 7 {
		if n := cp.count("POST /jobs/" + strconv.Itoa(id+1) + "/release"); n != 1 {
			t.Errorf("job %d was given back %d times, want once", id+1, n)
		}
	}
	if r := cp.reported(); len(r) != 0 {
		t.Errorf("a run that was cut short is not a result: %+v", r)
	}
}

func TestARecordingIsOpenedOnce(t *testing.T) {
	cp := newJobsCP(t)
	var opened atomic.Int32
	inner := cp.srv.Config.Handler
	cp.srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/record/rec-1/state") {
			opened.Add(1)
			for r.Context().Err() == nil && len(cp.questions(false)) < 3 {
				time.Sleep(10 * time.Millisecond) // it is still being opened when it is handed out again
			}
		}
		inner.ServeHTTP(w, r)
	})
	cp.instead = func(n int, _ asked, w http.ResponseWriter) bool {
		if n > 1 {
			return false
		}
		io.WriteString(w, `{"jobs":[],"record":{"id":"rec-1","url":"https://example.com"}}`)
		return true
	}
	a := newTestAgent(t, cp.srv.URL)
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	a.testsDir = filepath.Join(file, "tests") // there cannot be such a folder, so it says once that it cannot record, and that is all
	running(t, a)
	untilTrue(t, "a third question", func() bool { return len(cp.questions(false)) == 3 })
	untilTrue(t, "the end of the recording", func() bool { return cp.count("POST /record/rec-1/state") > 0 })
	time.Sleep(100 * time.Millisecond)
	if n := opened.Load(); n != 1 {
		t.Errorf("it was opened %d times, want once", n)
	}
}

// captureLog collects what the agent logs until the test ends.
func captureLog(t *testing.T) (text func() string) {
	var mu sync.Mutex
	var b strings.Builder
	was := log.Writer()
	log.SetOutput(writerFunc(func(p []byte) (int, error) { mu.Lock(); defer mu.Unlock(); return b.Write(p) }))
	t.Cleanup(func() { log.SetOutput(was) })
	return func() string { mu.Lock(); defer mu.Unlock(); return b.String() }
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }
