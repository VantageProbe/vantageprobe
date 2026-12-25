package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

const milli = time.Millisecond

func TestResultsThatFinishTogetherGoTogether(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.finished(t, 1) // a lone one goes at once
		time.Sleep(100 * milli)
		a.finished(t, 2, 3)
		time.Sleep(50 * milli)
		a.finished(t, 4)
		time.Sleep(time.Second)
		a.finished(t, 5)
		time.Sleep(50 * milli)
		a.finished(t, upTo(101, 230)...)
		time.Sleep(time.Second)
		var got []string
		for _, l := range cp.letters("/results/batch") {
			got = append(got, fmt.Sprintf("%d at %s", len(l.jobs), l.at))
		}
		// a full request does not wait for more, and the rest goes as soon as the next one may
		want := []string{"1 at 0s", "3 at 250ms", "1 at 1.15s", "100 at 1.2s", "30 at 1.45s"}
		if !slices.Equal(got, want) {
			t.Errorf("requests with %v, want %v", got, want)
		}
		if n := len(cp.has()); n != 135 || cp.twice > 0 {
			t.Errorf("%d results arrived, and %d of them twice; want 135 once", n, cp.twice)
		}
		if left := a.inSpool("*"); len(left) != 0 {
			t.Errorf("nothing had to wait, and yet there is %v", left)
		}
	})
}

func TestRequestsAreNoLargerThanProxiesTake(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		large := func(job int64, kb int) {
			go a.deliver(t.Context(), Result{JobID: job, Status: "failed", Error: strings.Repeat("x", kb<<10)}, "")
			synctest.Wait()
		}
		a.finished(t, 1)
		for job := range int64(5) {
			large(10+job, 400)
		}
		large(20, 3000) // which is too large by itself, and still goes
		a.finished(t, 2)
		time.Sleep(5 * time.Second)
		for _, l := range cp.letters("/results/batch") {
			if len(l.jobs) > 1 && len(l.body) > maxRequest {
				t.Errorf("a request with jobs %v has %d KB", l.jobs, len(l.body)>>10)
			}
		}
		if n := len(cp.has()); n != 8 {
			t.Errorf("%d of 8 results arrived", n)
		}
	})
}

func TestALostAnswerCostsASecondAndNotTheEvidence(t *testing.T) {
	for name, repeated := range map[string]verdict{"by this version": {Status: "ok"}, "by an older control plane": {Status: "invalid", Error: "job already completed"}} {
		t.Run(name, func(t *testing.T) {
			withOffice(t, func(t *testing.T, a *Agent, cp *office) {
				cp.judge(func(job int64) *verdict {
					if _, here := cp.taken[job]; here {
						return &repeated
					}
					return nil
				})
				var once bool
				cp.set(func(l letter) (*http.Response, error) {
					if !l.has(7) || once {
						return nil, nil
					}
					once = true
					_, _ = cp.usual(l) // it takes the result, and the answer never arrives
					return nil, errCut
				})
				a.deliver(t.Context(), Result{JobID: 7, Status: "failed"}, archive(t, "video"))
				time.Sleep(3 * time.Second)
				if got := cp.archives()[7]; got != "video" {
					t.Errorf("the evidence that arrived is %q", got)
				}
				if left := a.inSpool("*"); len(left) != 0 {
					t.Errorf("still in the spool: %v", left)
				}
				if n, _ := a.out.status(); n != 0 {
					t.Errorf("%d results still count as waiting", n)
				}
			})
		})
	}
}

func TestAnOutageLosesNothingAndIsOverAtOnce(t *testing.T) {
	out := captureLog(t)
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.finished(t, 1)
		time.Sleep(time.Second)
		cp.set(func(letter) (*http.Response, error) { return nil, errNoWay })
		const n = 600
		for job := range int64(n) { // over three hours
			a.finished(t, 1000+job)
			time.Sleep(20 * time.Second)
			if job == 30 {
				if waiting, oldest := a.out.status(); waiting != 31 || oldest != 620 {
					t.Errorf("%d results wait, the oldest for %d s; want 31 and 620", waiting, oldest)
				}
			}
		}
		if files := a.inSpool(".json"); len(files) != n {
			t.Fatalf("%d results are on disk, want %d", len(files), n)
		}
		for i, l := range cp.letters("/results/batch") {
			if i > 1 && len(l.jobs) > 0 {
				t.Fatalf("request %d of an outage holds %d results: an empty one says as much", i, len(l.jobs))
			}
		}
		if tries := len(cp.letters("/results/batch")); tries < 200 || tries > 800 {
			t.Errorf("%d tries in more than three hours", tries)
		}

		cp.set(nil)
		over := time.Since(cp.began)
		before := len(cp.letters("/results/batch"))
		time.Sleep(50 * time.Second)
		has := cp.has()
		if len(has) != n+1 {
			t.Fatalf("%d results have arrived, want all %d", len(has), n+1)
		}
		if after := cp.letters("/results/batch")[before:]; len(after) > 8 {
			t.Errorf("it took %d requests for %d results", len(after), n)
		}
		if has[1000+n-1] > has[1000] {
			t.Errorf("the newest arrived after the oldest")
		}
		for job, at := range has {
			if at-over > 47*time.Second {
				t.Errorf("job %d arrived %s after the outage", job, at-over)
			}
		}
		if left := a.inSpool("*"); len(left) != 0 {
			t.Errorf("still in the spool: %v", left)
		}
	})
	if got := out(); !strings.Contains(got, "600 result(s) that had to wait have been delivered") {
		t.Errorf("the log says\n%s", got)
	}
	if n := strings.Count(out(), "\n"); n > 25 {
		t.Errorf("%d lines for one outage of three hours:\n%s", n, out())
	}
}

func TestTheWayBackIsTakenWhenAnybodyFindsIt(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		cp.set(func(letter) (*http.Response, error) { return nil, errNoWay })
		a.finished(t, 1)
		time.Sleep(10 * time.Minute) // it tries every half a minute by now
		cp.set(nil)
		back := time.Since(cp.began)
		if _, err := a.call(t.Context(), a.api, "POST", "/api/v1/agent/heartbeat", struct{}{}, nil); err != nil {
			t.Fatal(err)
		}
		time.Sleep(3 * time.Second)
		if at, here := cp.has()[1]; !here || at-back > 2*time.Second {
			t.Errorf("a heartbeat got through, and the result arrived %s later (%v)", at-back, here)
		}
	})
}

// Whatever stumbles over one result, the others must not wait for it.
func TestOneResultThatIsRefusedDoesNotHoldUpTheOthers(t *testing.T) {
	refuse := func(code int, body string) func(l letter) (*http.Response, error) {
		return func(l letter) (*http.Response, error) {
			if l.has(13) {
				return says(code, body)
			}
			return nil, nil
		}
	}
	for name, tc := range map[string]struct {
		answer  func(l letter) (*http.Response, error)
		verdict *verdict
		dropped bool // at once: the control plane itself says that it will never take it
	}{
		"a proxy with a size limit":        {answer: refuse(413, "<h1>Request Entity Too Large</h1>")},
		"a firewall that says so":          {answer: refuse(403, "<h1>Blocked</h1>")},
		"a firewall that cuts the line":    {answer: func(l letter) (*http.Response, error) { return nil, map[bool]error{true: errCut}[l.has(13)] }},
		"a control plane that breaks down": {answer: refuse(502, "<h1>Bad Gateway</h1>")},
		"a failure in the control plane":   {answer: refuse(500, `{"error":"internal error"}`)},
		"its database":                     {verdict: &verdict{"retry", "internal error"}},
		"it does not take the request":     {answer: refuse(400, `{"error":"not a result"}`), dropped: true},
		"it does not take the result":      {verdict: &verdict{"invalid", "not a result"}, dropped: true},
	} {
		t.Run(name, func(t *testing.T) {
			out := captureLog(t)
			withOffice(t, func(t *testing.T, a *Agent, cp *office) {
				cp.set(tc.answer)
				cp.judge(func(job int64) *verdict {
					if job == 13 {
						return tc.verdict
					}
					return nil
				})
				a.finished(t, 1)
				time.Sleep(time.Second)
				first := time.Since(cp.began)
				go a.deliver(t.Context(), Result{JobID: 13, Status: "failed"}, archive(t, "video"))
				a.finished(t, upTo(2, 12)...)
				a.finished(t, upTo(14, 40)...)
				time.Sleep(10 * time.Second)
				for job, at := range cp.has() {
					if at-first > 8*time.Second {
						t.Errorf("job %d had to wait %s for the one that is refused", job, at-first)
					}
				}
				if n := len(cp.has()); n != 39 {
					t.Fatalf("%d of the 39 others arrived", n)
				}
				if n := len(a.inSpool(".json")); (n == 0) != tc.dropped || n > 1 {
					t.Errorf("%d results on disk, dropped: %v", n, tc.dropped)
				}

				// the ones that come after it do not wait at all
				before := len(cp.letters("/results/batch"))
				worst := time.Duration(0)
				for job := range int64(12 * 23) {
					handedIn := time.Since(cp.began)
					a.finished(t, 1000+job)
					time.Sleep(5 * time.Minute)
					at, here := cp.has()[1000+job]
					if !here {
						t.Fatalf("job %d has not arrived after 5 minutes", 1000+job)
					}
					worst = max(worst, at-handedIn)
				}
				if worst > 750*milli {
					t.Errorf("one of the later ones waited %s", worst)
				}
				tries := 0
				for _, l := range cp.letters("/results/batch")[before:] {
					if l.has(13) {
						tries++
					}
				}
				if (tries == 0) != tc.dropped || tries > 200 {
					t.Errorf("it was tried %d times in a day", tries)
				}
				if tc.dropped {
					return
				}
				if n := len(a.inSpool("*")); n != 2 {
					t.Errorf("it waits with its evidence: %v", a.inSpool("*"))
				}
				for job := range int64(2 * 12) {
					a.finished(t, 10_000+job)
					time.Sleep(5 * time.Minute)
				}
				if left := a.inSpool("*"); len(left) != 0 {
					t.Errorf("after more than a day it is still there: %v", left)
				}
			})
			if n := strings.Count(out(), "\n"); n > 160 {
				t.Errorf("%d lines in the log:\n%s", n, out())
			}
		})
	}
}

func TestResultsNobodyTakesAreKept(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		// a firewall that turns down everything with a result in it, and lets the empty requests pass
		cp.set(func(l letter) (*http.Response, error) {
			if len(l.jobs) > 0 {
				return says(403, "<h1>Blocked</h1>")
			}
			return nil, nil
		})
		const n = 3 * 24 * 6
		for job := range int64(n) {
			a.finished(t, 1+job)
			time.Sleep(10 * time.Minute)
		}
		if left := len(a.inSpool(".json")); left != n {
			t.Fatalf("%d of %d results are left after three days: somebody will want them once this is repaired", left, n)
		}
		before := len(cp.letters("/results/batch"))
		for job := range int64(n) { // it is worse when there are many
			a.finished(t, 1000+job)
			time.Sleep(time.Second)
		}
		if tries := len(cp.letters("/results/batch")) - before; tries > n/3 {
			t.Errorf("%d requests in %d seconds", tries, n)
		}
		cp.set(nil)
		before = len(cp.letters("/results/batch"))
		time.Sleep(time.Minute)
		if left := len(a.inSpool("*")); left > 0 {
			t.Errorf("%d of %d results are still there a minute after the repair", left, 2*n)
		}
		if tries := len(cp.letters("/results/batch")) - before; tries > 40 {
			t.Errorf("that took %d requests", tries)
		}
	})
}

// The day after which a result is given up is one in which others could get through.
func TestAnOutageDoesNotCountAgainstAResultThatWasRefused(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		refuse := func(l letter) (*http.Response, error) {
			if l.has(13) {
				return says(403, "<h1>Blocked</h1>")
			}
			return nil, nil
		}
		hours := func(n int) { // with a check that runs every hour
			for range n {
				a.finished(t, 1000+int64(len(cp.has())))
				time.Sleep(time.Hour)
			}
		}
		cp.set(refuse)
		a.finished(t, 1, 13)
		hours(12)
		cp.set(func(letter) (*http.Response, error) { return nil, errNoWay })
		time.Sleep(72 * time.Hour)
		cp.set(refuse)
		hours(11)
		if n := len(a.inSpool(".json")); n != 1 {
			t.Errorf("%d results wait after 23 hours in which others could get through, want 1", n)
		}
		hours(2)
		if n := len(a.inSpool(".json")); n != 0 {
			t.Errorf("%d results wait after more than a day of that, want none", n)
		}
		if n := len(cp.has()); n != 26 {
			t.Errorf("%d other results have arrived, want 26", n)
		}
	})
}

func TestAControlPlaneThatCanStoreNothingIsLeftAlone(t *testing.T) {
	for name, answer := range map[string]func(l letter) (*http.Response, error){
		"result by result": func(l letter) (*http.Response, error) {
			out := make([]verdict, len(l.jobs))
			for i := range out {
				out[i] = verdict{"retry", "the database is down"}
			}
			b, _ := json.Marshal(map[string]any{"results": out})
			return says(200, string(b))
		},
		"as a whole":     func(l letter) (*http.Response, error) { return says(503, `{"error":"the database is down"}`) },
		"in its own way": func(l letter) (*http.Response, error) { return says(500, `{"error":"internal error"}`) },
	} {
		t.Run(name, func(t *testing.T) {
			out := captureLog(t)
			withOffice(t, func(t *testing.T, a *Agent, cp *office) {
				cp.set(answer)
				for job := range int64(120) {
					a.finished(t, 2*job+1, 2*job+2)
					time.Sleep(5 * time.Second)
				}
				if n := len(cp.letters("/results/batch")); n > 90 {
					t.Errorf("%d requests in ten minutes", n)
				}
				cp.set(nil)
				before := len(cp.letters("/results/batch"))
				time.Sleep(47 * time.Second)
				if n := len(cp.has()); n != 240 {
					t.Errorf("%d of 240 results arrived within 47 seconds", n)
				}
				if n := len(cp.letters("/results/batch")) - before; n > 14 {
					t.Errorf("that took %d requests", n)
				}
			})
			if got := out(); !strings.Contains(got, "the control plane takes no results at the moment") || !strings.Contains(got, "the control plane takes results again") ||
				strings.Count(got, "\n") > 4 {
				t.Errorf("the log says\n%s", got)
			}
		})
	}
}

func TestItComesBackNoSoonerThanItIsAskedTo(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		cp.set(func(l letter) (*http.Response, error) {
			if l.at < 5*time.Second {
				return says(503, `{"error":"too busy"}`, "Retry-After", "20")
			}
			return nil, nil
		})
		a.finished(t, 1, 2, 3)
		time.Sleep(40 * time.Second)
		got := cp.letters("/results/batch")
		if len(got) < 2 || got[1].at < 20*time.Second || got[1].at > 31*time.Second || len(cp.has()) != 3 {
			t.Errorf("%d requests, and %d results arrived; the second request should come 20 to 30 seconds after the first", len(got), len(cp.has()))
		}
	})
}

func TestTheNextProcessSendsWhatWasLeft(t *testing.T) {
	withOffice(t, func(t *testing.T, _ *Agent, cp *office) {
		dir := t.TempDir()
		a := cp.agent(dir)
		stop := a.startSending(t.Context())
		cp.set(func(l letter) (*http.Response, error) { <-l.ctx.Done(); return nil, l.ctx.Err() })
		settled := make(chan struct{})
		for job := range int64(5) { // one request with these is under way, and the rest wait for it
			go func() {
				a.deliver(t.Context(), Result{JobID: 1 + job, Status: "failed"}, archive(t, fmt.Sprint("video ", 1+job)))
				settled <- struct{}{}
			}()
			time.Sleep(100 * milli)
		}
		stop()
		for range 5 {
			<-settled
		}
		if n := len(a.inSpool(".json")); n != 5 {
			t.Fatalf("%d of 5 results are on disk", n)
		}
		a.finished(t, 6) // a check that ended after that
		if n := len(a.inSpool(".json")); n != 6 {
			t.Errorf("a result that comes when nothing is sent any more is not on disk")
		}

		// and what may be there besides
		write := func(name, content string) {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		write("8-100.json", `{"job_id":8,"sta`)          // cut off when the power failed
		write("9-100.json.part", `{"job_id":9,"sta`)     // or when the agent was killed
		write("9-100.tar.gz.part", "half a video")       //
		write("1-50.tar.gz", "video of a delivered one") // the result was delivered, and then the agent was killed
		cp.set(nil)
		cp.taken[1] = 0
		next := cp.agent(dir)
		stop = next.startSending(t.Context())
		time.Sleep(5 * time.Second)
		stop()
		if has := cp.has(); len(has) != 6 {
			t.Errorf("results of %d jobs have arrived, want 6", len(has))
		}
		for job := range int64(5) {
			if got, want := cp.archives()[1+job], fmt.Sprint("video ", 1+job); got != want && 1+job != 1 {
				t.Errorf("the evidence of job %d is %q, want %q", 1+job, got, want)
			}
		}
		if n := len(cp.letters("/results/1/artifacts")); n != 2 {
			t.Errorf("%d archives of job 1 were sent, want both", n)
		}
		if left := next.inSpool("*"); len(left) != 0 {
			t.Errorf("still in the spool: %v", left)
		}
	})
}

func TestWithoutADiskResultsWaitInMemory(t *testing.T) {
	out := captureLog(t)
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		if err := os.RemoveAll(a.spoolDir); err != nil {
			t.Fatal(err)
		}
		cp.set(func(letter) (*http.Response, error) { return nil, errNoWay })
		large := func(job int64) {
			go a.deliver(t.Context(), Result{JobID: job, Status: "failed", Error: strings.Repeat("x", 1<<20)}, "")
			synctest.Wait()
		}
		for job := range int64(40) {
			large(1 + job)
			time.Sleep(time.Second)
		}
		time.Sleep(time.Minute)
		cp.set(nil)
		time.Sleep(time.Minute)
		has := cp.has()
		if _, newest := has[40]; !newest || len(has) < 30 || len(has) > 32 {
			t.Errorf("%d of 40 results of a megabyte arrived (the newest: %v), want as many as fit into 32 MB", len(has), newest)
		}
	})
	for _, want := range []string{"cannot be written to", "the oldest are dropped"} {
		if !strings.Contains(out(), want) {
			t.Errorf("the log does not say %q:\n%s", want, out())
		}
	}
}

func TestTheOldestMakeRoomForNewOnes(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.out.max = 100 << 10
		cp.set(func(letter) (*http.Response, error) { return nil, errNoWay })
		for job := range int64(30) {
			go a.deliver(t.Context(), Result{JobID: 1 + job, Status: "failed", Error: strings.Repeat("x", 10<<10)}, archive(t, "video"))
			time.Sleep(time.Minute)
		}
		files := a.inSpool(".json")
		if len(files) != 9 || len(a.inSpool(".tar.gz")) != 9 {
			t.Fatalf("%d results and %d archives wait, want 9 of each: %v", len(files), len(a.inSpool(".tar.gz")), a.inSpool("*"))
		}
		cp.set(nil)
		time.Sleep(time.Minute)
		for job := range int64(30) {
			if _, here := cp.has()[1+job]; here != (1+job > 21) {
				t.Errorf("job %d arrived: %v", 1+job, here)
			}
		}
		if len(cp.archives()) != 9 {
			t.Errorf("%d archives arrived, want 9", len(cp.archives()))
		}
	})
}

func TestAResultWhoseDetailsCannotBeSentStillCounts(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.deliver(t.Context(), Result{JobID: 1, Status: "failed", Error: "HTTP 500", Data: json.RawMessage(`{"half":`)}, "")
		if got := cp.letters("/results/batch")[0].body; !strings.Contains(got, "HTTP 500") {
			t.Errorf("it sent %s", got)
		}
	})
}

// A connection that has been idle can be dead without anybody knowing. Go then sends the request once more by itself, if it may.
func TestADeadConnectionIsNotAFailure(t *testing.T) {
	var requests, empty atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Results []json.RawMessage }
		_ = json.NewDecoder(r.Body).Decode(&in)
		if len(in.Results) == 0 {
			empty.Add(1)
		}
		if requests.Add(1) == 2 {
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				conn.Close()
			}
			return
		}
		_, _ = w.Write([]byte(`{"results":[{"status":"ok"}]}`))
	}))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	defer a.startSending(t.Context())()
	for job := range int64(2) {
		a.deliver(t.Context(), Result{JobID: 1 + job, Status: "passed"}, "")
	}
	if left, _ := a.out.status(); left != 0 || requests.Load() != 3 || empty.Load() != 0 {
		t.Errorf("%d results wait after %d requests, %d of them empty; want none after 3", left, requests.Load(), empty.Load())
	}
}

func TestAStoppingAgentSendsWhatItHasFirst(t *testing.T) {
	cp := newJobsCP(t)
	var held atomic.Int32
	slow := make(chan struct{})
	cp.posting = func(http.ResponseWriter, *http.Request) bool {
		held.Add(1)
		<-slow
		return false
	}
	a := newTestAgent(t, cp.srv.URL)
	cp.add(shortJob(t, 1), shortJob(t, 2))
	stop := running(t, a)
	untilTrue(t, "a request with a result", func() bool { return held.Load() > 0 })
	time.AfterFunc(300*milli, func() { close(slow) })
	stop()
	if n := len(cp.reported()); n != 2 {
		t.Errorf("%d results arrived before the agent stopped, want 2", n)
	}
	left := slices.DeleteFunc(a.inSpool("*"), func(f string) bool { return f == filepath.Base(aliveFile("")) }) // the heartbeat's
	if len(left) != 0 {
		t.Errorf("in the spool: %v", left)
	}
}
