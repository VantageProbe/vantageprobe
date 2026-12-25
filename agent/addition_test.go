package main

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// tracing is a result whose path is there after d.
func tracing(job int64, d time.Duration) Result {
	done := make(chan struct{})
	time.AfterFunc(d, func() { close(done) })
	return Result{JobID: job, Status: "failed", Data: json.RawMessage(`{"status_code":503}`),
		late: &late{waits: []<-chan struct{}{done}, facts: func() map[string]any { return map[string]any{"path_target": "site.test"} }}}
}

func (o *office) addedAt(job int64) (time.Duration, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	at, ok := o.added[job]
	return at, ok
}

func TestAResultDoesNotWaitForItsPath(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.feat.additions.Store(true)
		a.deliver(t.Context(), tracing(1, 18*time.Second), "")
		if at, ok := cp.has()[1]; !ok || at > time.Second {
			t.Fatalf("the result: %v %v", at, ok)
		}
		if b := cp.letters("/results/batch")[0].body; !strings.Contains(b, `"path_pending":true`) {
			t.Fatalf("%s", b)
		}
		time.Sleep(20 * time.Second)
		if at, ok := cp.addedAt(1); !ok || at < 18*time.Second || at > 19*time.Second {
			t.Fatalf("its path: %v %v", at, ok)
		}
		ls := cp.letters("/results/batch")
		if b := ls[len(ls)-1].body; !strings.Contains(b, `{"job_id":1,"adds":{"path_target":"site.test"}}`) {
			t.Fatalf("%s", b)
		}
	})
}

func TestWhatIsThereAlreadyGoesWithTheResult(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.feat.additions.Store(true)
		res := tracing(1, 0)
		synctest.Wait()
		time.Sleep(time.Millisecond)
		a.deliver(t.Context(), res, "")
		time.Sleep(time.Minute)
		ls := cp.letters("/results/batch")
		if len(ls) != 1 || strings.Contains(ls[0].body, "path_pending") || !strings.Contains(ls[0].body, "site.test") || !strings.Contains(ls[0].body, "503") {
			t.Fatalf("%+v", ls)
		}
	})
}

func TestAnOlderControlPlaneGetsTheResultWithItsPath(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.deliver(t.Context(), tracing(1, 6*time.Second), "")
		ls := cp.letters("/results/batch")
		if len(ls) != 1 || ls[0].at < 6*time.Second || strings.Contains(ls[0].body, "path_pending") || !strings.Contains(ls[0].body, "site.test") {
			t.Fatalf("%+v", ls)
		}
	})
}

func TestAnAdditionNeverOvertakesItsResult(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.feat.additions.Store(true)
		cp.set(func(l letter) (*http.Response, error) { return nil, errNoWay })
		for job := range int64(250) {
			go a.deliver(t.Context(), tracing(1+job, 5*time.Second), "")
		}
		time.Sleep(time.Minute)
		if n, _ := a.out.status(); n != 250 {
			t.Fatalf("%d results wait", n)
		}
		if got := len(a.inSpool(".json")); got != 500 {
			t.Fatalf("%d files: the results and what follows them are on disk", got)
		}
		cp.set(nil)
		time.Sleep(2 * time.Minute)
		for job := range int64(250) {
			if _, ok := cp.addedAt(1 + job); !ok {
				t.Fatalf("job %d has no path", 1+job)
			}
		}
		for _, l := range cp.letters("/results/batch") {
			if l.adds != 0 && l.adds != len(l.jobs) {
				t.Fatalf("a request holds %d additions among %d", l.adds, len(l.jobs))
			}
		}
		if left := a.inSpool(".json"); len(left) != 0 {
			t.Fatalf("left on disk: %v", left)
		}
	})
}

func TestAdditionsHoldUpNoResults(t *testing.T) {
	withOffice(t, func(t *testing.T, a *Agent, cp *office) {
		a.feat.additions.Store(true)
		cp.set(func(l letter) (*http.Response, error) {
			if l.adds > 0 {
				time.Sleep(4 * time.Second) // it looks up the names of the routers
			}
			return nil, nil
		})
		for job := range int64(60) {
			go func() {
				began := time.Now()
				a.deliver(t.Context(), tracing(1+job, time.Second), "")
				if took := time.Since(began); took > time.Second {
					t.Errorf("job %d took %v", 1+job, took)
				}
			}()
			time.Sleep(time.Second)
		}
		time.Sleep(30 * time.Second)
		var last time.Duration
		for _, l := range cp.letters("/results/batch") {
			if l.adds == 0 {
				continue
			}
			if last != 0 && l.at < last+4*time.Second {
				t.Fatalf("two requests with additions at once: %v and %v", last, l.at)
			}
			last = l.at
		}
		if _, ok := cp.addedAt(60); !ok {
			t.Fatal("the last one has no path")
		}
	})
}

func TestAdditionsOutliveARestart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cp := &office{began: time.Now(), taken: map[int64]time.Duration{}, added: map[int64]time.Duration{}, evidence: map[int64]string{}}
		dir := t.TempDir()
		a := cp.agent(dir)
		a.feat.additions.Store(true)
		cp.set(func(l letter) (*http.Response, error) { return nil, errNoWay })
		stop := a.startSending(t.Context())
		a.deliver(t.Context(), tracing(1, time.Second), "")
		time.Sleep(10 * time.Second)
		stop()
		cp.set(nil)
		b := cp.agent(dir)
		stop = b.startSending(t.Context())
		time.Sleep(time.Minute)
		stop()
		if _, ok := cp.has()[1]; !ok {
			t.Fatal("the result is lost")
		}
		if _, ok := cp.addedAt(1); !ok {
			t.Fatal("its path is lost")
		}
	})
}

// What follows a result is described in the same schema: every fact an agent adds has to be there, or the control plane leaves it out.
func TestAdditionMatchesSchema(t *testing.T) {
	raw, err := os.ReadFile("../controlplane/result.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Definitions struct {
			Addition struct {
				Required   []string
				Properties struct {
					Adds struct {
						Properties map[string]struct{ Type string }
					}
				}
			}
		}
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	var item map[string]any
	_ = json.Unmarshal(mustJSON(Addition{JobID: 1, Adds: json.RawMessage(`{}`)}), &item)
	for _, name := range schema.Definitions.Addition.Required {
		if _, ok := item[name]; !ok {
			t.Errorf("an addition needs %q", name)
		}
	}
	ip := "192.0.2.1"
	hops := []Hop{{Hop: 1, IP: &ip, Sent: 5, AvgMs: 2, JitterMs: 0.5}}
	done := make(chan struct{})
	close(done)
	n := &runNetwork{began: time.Now(), target: "site.test", about: "Through a proxy.",
		path: &measurement[foundPath]{done: done, at: time.Now().Add(-time.Hour), val: foundPath{hops: hops, note: "n", mp: &MultiPath{}}}}
	facts := map[string]any{"proxy": proxyStats{Used: true}}
	n.addPath(facts, time.Now())
	var sent map[string]any
	_ = json.Unmarshal(mustJSON(facts), &sent)
	known := schema.Definitions.Addition.Properties.Adds.Properties
	for name, v := range sent {
		kind := ""
		switch v.(type) {
		case string:
			kind = "string"
		case float64:
			kind = "number"
		case []any:
			kind = "array"
		case map[string]any:
			kind = "object"
		}
		if known[name].Type != kind {
			t.Errorf("%s is sent as %s, and the schema says %q", name, kind, known[name].Type)
		}
	}
	if len(sent) != len(known) {
		t.Errorf("sent %d kinds of facts, the schema knows %d", len(sent), len(known))
	}
}
