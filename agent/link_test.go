package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestFeaturesFollowTheHeartbeatReply(t *testing.T) {
	var f features
	if f.older.Load() {
		t.Fatal("a control plane is taken for a new one until it says otherwise")
	}
	f.set([]string{"gzip", "lanes"})
	if !f.gzip.Load() || f.channel.Load() || f.older.Load() {
		t.Fatal("gzip and lanes only")
	}
	f.set([]string{"channel", "something-new"})
	if f.gzip.Load() || !f.channel.Load() || !f.older.Load() {
		t.Fatal("features follow the latest reply, and unknown ones are ignored")
	}
}

func TestLargeBodiesAreCompressedOnlyWhenAccepted(t *testing.T) {
	big := map[string]string{"text": strings.Repeat("https://cdn.example.com/a.js ", 400)}
	for _, accepts := range []bool{true, false} {
		withOffice(t, func(t *testing.T, a *Agent, cp *office) {
			a.feat.gzip.Store(accepts)
			for _, body := range []any{big, map[string]string{"text": "small"}} {
				if code, err := a.call(t.Context(), a.api, "POST", "/api/v1/agent/heartbeat", body, nil); err != nil || code != 200 {
					t.Fatalf("%d %v", code, err)
				}
			}
			if got := cp.letters("/heartbeat"); got[0].gzipped != accepts || got[1].gzipped {
				t.Errorf("accepted %v: the large one compressed %v, the small one %v", accepts, got[0].gzipped, got[1].gzipped)
			}
		})
	}
}

func TestWhatAnAnswerSaysAboutTheWay(t *testing.T) {
	for name, tc := range map[string]struct {
		answer  func(w http.ResponseWriter)
		reached bool
		says    string
	}{
		"an answer":              {func(w http.ResponseWriter) { io.WriteString(w, `{"ok":true}`) }, true, "HTTP 200"},
		"nothing to say":         {func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) }, true, "HTTP 204"},
		"its own refusal":        {func(w http.ResponseWriter) { w.WriteHeader(403); io.WriteString(w, `{"error":"agent is disabled"}`) }, true, "agent is disabled (HTTP 403)"},
		"its own failure":        {func(w http.ResponseWriter) { w.WriteHeader(500); io.WriteString(w, `{"error":"internal error"}`) }, true, "internal error (HTTP 500)"},
		"a proxy without it":     {func(w http.ResponseWriter) { w.WriteHeader(502); io.WriteString(w, "<h1>Bad Gateway</h1>") }, false, "HTTP 502"},
		"an ingress without it":  {func(w http.ResponseWriter) { http.Error(w, "default backend - 404", 404) }, false, "HTTP 404"},
		"half an answer":         {func(w http.ResponseWriter) { w.Header().Set("Content-Length", "90"); io.WriteString(w, `{"ok":`) }, false, "HTTP 200"},
		"somebody else's page":   {func(w http.ResponseWriter) { io.WriteString(w, "<html>Sign in to the guest network</html>") }, false, "HTTP 200"},
		"a connection that dies": {func(http.ResponseWriter) { panic(http.ErrAbortHandler) }, false, "HTTP 0"},
	} {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { tc.answer(w) }))
			defer srv.Close()
			a := newTestAgent(t, srv.URL)
			r, err := a.request(t.Context(), a.api, "POST", "/x", nil, &struct{}{})
			if reached := a.link.lostNow() == nil; reached != tc.reached || reached != (r.again == nil) {
				t.Errorf("reached %v (%v), want %v: %s %v", reached, r.again == nil, tc.reached, r, err)
			}
			if r.String() != tc.says {
				t.Errorf("it says %q, want %q", r, tc.says)
			}
		})
	}
}

func TestGivingUpOnAnAnswerSaysNothingAboutTheWay(t *testing.T) {
	hold := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-hold }))
	defer srv.Close()
	defer close(hold)
	a := newTestAgent(t, srv.URL)
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(50*time.Millisecond, cancel)
	if r, err := a.request(ctx, a.api, "POST", "/x", nil, nil); err == nil || r.again != nil || a.link.lostNow() != nil {
		t.Errorf("a request that the agent took back counts as an outage: %v", err)
	}
	ctx, cancel = context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if r, err := a.request(ctx, a.api, "POST", "/x", nil, nil); err == nil || r.again == nil {
		t.Errorf("one that nobody answered in time does not: %v", err)
	}
}

func TestWhoeverWaitsForTheControlPlaneHearsThatItIsBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var l link
		began := time.Now()
		woken := make(chan time.Duration)
		for range 3 {
			again := l.lost("connection refused")
			go func() {
				sleepUnless(t.Context(), time.Hour, again)
				woken <- time.Since(began)
			}()
		}
		time.Sleep(10 * time.Second)
		l.reached()
		for range 3 {
			if d := <-woken; d < 10*time.Second || d > 11*time.Second {
				t.Errorf("it went on after %s, want within the second after the tenth", d)
			}
		}
		if l.lostNow() != nil {
			t.Error("it is still taken for lost")
		}
	})
}

func TestAnOutageIsLoggedOnce(t *testing.T) {
	out := captureLog(t)
	synctest.Test(t, func(t *testing.T) {
		var l link
		l.lost("connection refused") // nobody has reached it since the agent started, so it says so at once
		l.reached()
		for range 3 { // too short for a line
			l.lost("EOF")
			time.Sleep(time.Second)
			l.reached()
		}
		for range 25 * 60 {
			l.lost("HTTP 502")
			time.Sleep(time.Second)
		}
		l.reached()
		l.reached()
	})
	want := []string{
		"the control plane cannot be reached: connection refused. Trying again until it can",
		"the control plane can be reached again, after 0s",
		"the control plane cannot be reached: HTTP 502. Trying again until it can",
		"the control plane cannot be reached: HTTP 502. Trying again until it can (for 10m5s now)",
		"the control plane cannot be reached: HTTP 502. Trying again until it can (for 20m5s now)",
		"the control plane can be reached again, after 25m0s",
	}
	got := strings.Split(strings.TrimSpace(out()), "\n")
	for i := range max(len(got), len(want)) {
		var g, w string
		if i < len(got) {
			_, g, _ = strings.Cut(got[i], " the ")
			g = "the " + g
		}
		if i < len(want) {
			w = want[i]
		}
		if g != w {
			t.Errorf("line %d is %q, want %q", i+1, g, w)
		}
	}
}

func TestPausesGrowAndTheControlPlaneHasTheLastWord(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var p pace
		for i, want := range []time.Duration{250 * milli, 500 * milli, 1 * time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second, 30 * time.Second} {
			p.slower(minBackoff, maxBackoff, 0)
			if d := time.Until(p.until); p.pause != want || d < want/2 || d > want*3/2 {
				t.Errorf("pause %d is %s, and ends in %s; want about %s", i+1, p.pause, d, want)
			}
		}
		p = pace{}
		p.slower(minBackoff, maxBackoff, 20*time.Second)
		if d := time.Until(p.until); d < 20*time.Second || d > 30*time.Second {
			t.Errorf("it asked for 20 seconds, and the wait is %s", d)
		}
	})
}
