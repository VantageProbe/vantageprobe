package main

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestASensitiveCheckWaitsForTheBrowserToFinish(t *testing.T) {
	a := &Agent{browserSem: make(chan struct{}, 1)}
	a.browserSem <- struct{}{}
	go func() { time.Sleep(400 * time.Millisecond); <-a.browserSem }()
	q := a.beginQuiet(context.Background(), "ping", 5*time.Second)
	if q.waited < 300*time.Millisecond || q.waited > 3*time.Second {
		t.Fatalf("waited %s, want about 400ms", q.waited)
	}
	if quietRunning.Load() != 1 {
		t.Fatalf("a running sensitive check is counted, got %d", quietRunning.Load())
	}
	p := q.end(a, map[string]any{"busy": false})
	if quietRunning.Load() != 0 {
		t.Fatal("the count goes back down")
	}
	if p["browser_during"] != nil || p["busy"] != false {
		t.Fatalf("no browser overlapped the check: %v", p)
	}
}

func TestACheckThatOverlapsABrowserSaysSo(t *testing.T) {
	a := &Agent{browserSem: make(chan struct{}, 1)}
	a.browserSem <- struct{}{} // never released: the wait gives up
	q := a.beginQuiet(context.Background(), "traceroute", 300*time.Millisecond)
	p := q.end(a, map[string]any{"busy": true, "reason": "the machine's CPU was 97% used"})
	if p["browser_during"] != true || p["busy"] != true {
		t.Fatalf("want browser_during and busy: %v", p)
	}
	r := p["reason"].(string)
	if !strings.HasPrefix(r, "the machine's CPU was 97% used; ") || !strings.Contains(r, "browser test ran") {
		t.Fatalf("both reasons are kept: %q", r)
	}

	// a browser that starts while the check runs counts too
	b := &Agent{browserSem: make(chan struct{}, 1)}
	q = b.beginQuiet(context.Background(), "perf", time.Second)
	browsersBegun.Add(1)
	if p := q.end(b, nil); p["browser_during"] != true {
		t.Fatalf("a browser began during the check: %v", p)
	}
}

func TestABrowserWaitsForSensitiveChecksAndOthersAreLeftAlone(t *testing.T) {
	a := &Agent{browserSem: make(chan struct{}, 1)}
	q := a.beginQuiet(context.Background(), "udp", time.Second)
	done := make(chan time.Duration)
	go func() {
		start := time.Now()
		a.beginQuiet(context.Background(), "browser", 5*time.Second)
		done <- time.Since(start)
	}()
	time.Sleep(300 * time.Millisecond)
	q.end(a, nil)
	if d := <-done; d < 200*time.Millisecond {
		t.Fatalf("the browser started after %s, before the check ended", d)
	}
	a.browserSem <- struct{}{}
	if q := a.beginQuiet(context.Background(), "http", time.Second); q.sensitive || q.waited != 0 {
		t.Fatal("an HTTP check does not wait")
	}
	if q := a.beginQuiet(context.Background(), "ping", 0); q.waited != 0 {
		t.Fatal("QUIET_WAIT_S=0 never waits")
	} else {
		q.end(a, nil)
	}
}

func TestQuietWaitSetting(t *testing.T) {
	for v, want := range map[string]time.Duration{"": 30 * time.Second, "0": 0, "5": 5 * time.Second, "x": 30 * time.Second, "99999": 600 * time.Second} {
		t.Setenv("QUIET_WAIT_S", v)
		if got := quietWait(); got != want {
			t.Errorf("QUIET_WAIT_S=%q: %s, want %s", v, got, want)
		}
	}
}

func TestTheControlPlanesMillisecondClockIsPreferred(t *testing.T) {
	var c clockSkew
	now := time.Now()
	h := http.Header{}
	h.Set("Date", now.Add(time.Hour).UTC().Format(http.TimeFormat))
	h.Set("X-VantageProbe-Time", strconv.FormatInt(now.Add(50*time.Millisecond+1234*time.Millisecond).UnixMilli(), 10))
	c.observeHeader(now, now.Add(100*time.Millisecond), h)
	if ms, ok := c.get(); !ok || ms < 1230 || ms > 1240 {
		t.Fatalf("offset %d, want about 1234 (from the millisecond header, not Date)", ms)
	}
	// a slow request right after does not replace the quick one
	c.observeMs(now, now.Add(3*time.Second), now.Add(time.Minute).UnixMilli())
	if ms, _ := c.get(); ms < 1230 || ms > 1240 {
		t.Fatalf("a 3 s round trip replaced a 100 ms one: %d", ms)
	}
	// without the header, Date is used
	var d clockSkew
	h.Del("X-VantageProbe-Time")
	d.observeHeader(now, now, h)
	if ms, _ := d.get(); ms < 3_599_000 {
		t.Fatalf("Date fallback: %d", ms)
	}
}
