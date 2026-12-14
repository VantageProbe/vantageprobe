package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAPIMultiStepCapture(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login":
			w.Header().Set("X-Session", "s-42")
			_, _ = w.Write([]byte(`{"token":"abc123","user":{"id":7}}`))
		case "/orders/7":
			if r.Header.Get("Authorization") != "Bearer abc123" || r.Header.Get("X-Session") != "s-42" {
				w.WriteHeader(401)
				return
			}
			_, _ = w.Write([]byte(`{"orders":[{"id":1}],"state":"ok"}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	steps := []any{
		map[string]any{"name": "login", "method": "POST", "url": srv.URL + "/login", "body": `{"u":"x"}`,
			"assertions": []any{map[string]any{"kind": "status", "op": "=", "value": "200"}},
			"capture":    map[string]any{"token": "json $.token", "uid": "json $.user.id", "sess": "header X-Session"}},
		map[string]any{"name": "orders", "url": srv.URL + "/orders/{{uid}}", "headers": map[string]any{"Authorization": "Bearer {{token}}", "X-Session": "{{sess}}"},
			"assertions": []any{map[string]any{"kind": "json", "name": "$.state", "op": "=", "value": "ok"}}},
	}
	out := runAPI(context.Background(), Check{Type: "api", Target: srv.URL, Config: map[string]any{"steps": steps}})
	if out.Result.Status != "passed" {
		t.Fatalf("want passed, got %s: %s", out.Result.Status, out.Result.Error)
	}
	if _, ok := out.Result.Steps["login"]; !ok || len(out.Result.Steps) != 2 {
		t.Fatalf("steps timings: %v", out.Result.Steps)
	}
	var d map[string][]apiStepResult
	_ = json.Unmarshal(out.Result.Data, &d)
	if len(d["api_steps"]) != 2 || !d["api_steps"][1].OK {
		t.Fatalf("data: %s", out.Result.Data)
	}

	// A failing second step names the step and stops.
	steps[1].(map[string]any)["assertions"] = []any{map[string]any{"kind": "json", "name": "$.state", "op": "=", "value": "broken"}}
	out = runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, `step "orders"`) {
		t.Fatalf("want failure naming the step, got %s %q", out.Result.Status, out.Result.Error)
	}
	// Missing capture is a clear failure.
	steps[0].(map[string]any)["capture"] = map[string]any{"x": "json $.nope"}
	out = runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "could not capture") {
		t.Fatalf("got %q", out.Result.Error)
	}
	if out := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{}}); out.Result.Status != "failed" {
		t.Fatal("no steps must fail")
	}
}

const pingGood = `PING example.com (93.184.216.34) 56(84) bytes of data.
64 bytes from 93.184.216.34: icmp_seq=1 ttl=56 time=11.2 ms

--- example.com ping statistics ---
5 packets transmitted, 5 received, 0% packet loss, time 1203ms
rtt min/avg/max/mdev = 10.100/12.400/15.900/2.100 ms
`

func TestParsePing(t *testing.T) {
	s, err := parsePing(pingGood)
	if err != nil || s.Sent != 5 || s.Received != 5 || s.AvgMs != 12.4 || s.MaxMs != 15.9 {
		t.Fatalf("%+v %v", s, err)
	}
	s, err = parsePing("--- x ping statistics ---\n4 packets transmitted, 0 received, 100% packet loss, time 3000ms\n")
	if err != nil || s.LossPct != 100 {
		t.Fatalf("%+v %v", s, err)
	}
	if _, err := parsePing("garbage"); err == nil {
		t.Fatal("garbage must error")
	}
}

func TestRunPingWithFakeBinary(t *testing.T) {
	dir := t.TempDir()
	write := func(body string) {
		if err := os.WriteFile(filepath.Join(dir, "ping"), []byte("#!/bin/sh\ncat <<'EOF'\n"+body+"EOF\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	write(pingGood)
	out := runPing(context.Background(), Check{Target: "example.com", Config: map[string]any{"count": float64(5)}})
	if out.Result.Status != "passed" || out.Result.DurationMs != 12 {
		t.Fatalf("%+v", out.Result)
	}
	out = runPing(context.Background(), Check{Target: "example.com", Config: map[string]any{"max_avg_ms": float64(5)}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "over the 5 ms limit") {
		t.Fatalf("%+v", out.Result)
	}
	write("5 packets transmitted, 3 received, 40% packet loss, time 1ms\nrtt min/avg/max/mdev = 1/2/3/0.5 ms\n")
	out = runPing(context.Background(), Check{Target: "example.com", Config: map[string]any{}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "40% packet loss") {
		t.Fatalf("%+v", out.Result)
	}

	// A LAN target answers in well under 1 ms; that must not round to 0 (which the runner replaces
	// with wall time).
	write("5 packets transmitted, 5 received, 0% packet loss, time 1210ms\nrtt min/avg/max/mdev = 0.046/0.065/0.077/0.013 ms\n")
	out = runPing(context.Background(), Check{Target: "10.0.0.1", Config: map[string]any{}})
	if out.Result.Status != "passed" || out.Result.DurationMs != 1 {
		t.Fatalf("sub-ms ping should report 1 ms: %+v", out.Result)
	}
	// Real iputils ping: unknown host goes to stderr with exit 2 and no statistics.
	if err := os.WriteFile(filepath.Join(dir, "ping"), []byte("#!/bin/sh\necho 'ping: nope.invalid: Name or service not known' >&2\nexit 2\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	out = runPing(context.Background(), Check{Target: "nope.invalid", Config: map[string]any{}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "Name or service not known") {
		t.Fatalf("unknown host should report ping's message: %+v", out.Result)
	}
}

func TestAPIStepsKeepTheirRequestResponseAndCompletion(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Set-Cookie", "sid=abc123; HttpOnly")
			w.Header().Set("X-Request-Id", "req-1")
			fmt.Fprint(w, `{"token":"tok-secret-value","user":"ana"}`)
		case "/orders":
			if r.Header.Get("Authorization") != "Bearer tok-secret-value" {
				http.Error(w, "no", 401)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"orders":[1,2,3]}`)
		case "/broken":
			http.Error(w, "boom", 500)
		case "/big":
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprint(w, strings.Repeat("x", maxResponseBodyKept+500))
		case "/image":
			w.Header().Set("Content-Type", "image/png")
			w.Write([]byte{0x89, 'P', 'N', 'G', 0, 1, 2})
		}
	}))
	defer srv.Close()
	steps := []any{
		map[string]any{"name": "login", "method": "POST", "url": srv.URL + "/login?api_key=abc&page=2", "body": `{"user":"ana"}`,
			"headers":    map[string]any{"Content-Type": "application/json", "Authorization": "Bearer should-not-appear", "X-Trace": "t-1"},
			"assertions": []any{map[string]any{"kind": "status", "op": "=", "value": "200"}}, "capture": map[string]any{"token": "json $.token"}},
		map[string]any{"name": "orders", "url": srv.URL + "/orders", "headers": map[string]any{"Authorization": "Bearer {{token}}"},
			"assertions": []any{map[string]any{"kind": "json", "name": "$.orders", "op": "exists"}}},
		map[string]any{"name": "big", "url": srv.URL + "/big"},
		map[string]any{"name": "image", "url": srv.URL + "/image"},
		map[string]any{"name": "broken", "url": srv.URL + "/broken"},
		map[string]any{"name": "never", "url": srv.URL + "/orders"},
	}
	out := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps}})
	if out.Result.Status != "failed" {
		t.Fatalf("the broken step fails the run: %s", out.Result.Status)
	}
	var data struct {
		Steps      []apiStepResult `json:"api_steps"`
		Total      int             `json:"steps_total"`
		Passed     int             `json:"steps_passed"`
		Completion float64         `json:"completion_pct"`
		Tx         float64         `json:"transaction_ms"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil {
		t.Fatal(err)
	}
	if data.Total != 6 || data.Passed != 4 || int(data.Completion) != 66 {
		t.Fatalf("4 of 6 steps passed is 66 per cent: %d of %d, %.1f", data.Passed, data.Total, data.Completion)
	}
	if len(data.Steps) != 6 || !data.Steps[5].Skipped || data.Steps[5].Name != "never" {
		t.Fatalf("the step that was not tried is listed as not run: %+v", data.Steps)
	}
	login := data.Steps[0]
	if login.Method != "POST" || !strings.Contains(login.URL, "api_key=%5Bredacted%5D") || !strings.Contains(login.URL, "page=2") {
		t.Fatalf("the address keeps its shape and hides the credential in it: %s", login.URL)
	}
	if login.Request == nil || login.Request.Headers["Authorization"] != redacted || login.Request.Headers["X-Trace"] != "t-1" || login.Request.Body != `{"user":"ana"}` {
		t.Fatalf("the request: %+v", login.Request)
	}
	if login.Response == nil || login.Response.Headers["Set-Cookie"] != redacted || login.Response.Headers["X-Request-Id"] != "req-1" || !strings.Contains(login.Response.Body, `"user": "ana"`) || !strings.Contains(login.Response.Body, `"token": "`+redacted+`"`) {
		t.Fatalf("the response: %+v", login.Response)
	}
	if len(login.Captured) != 1 || login.Captured[0] != "token" {
		t.Fatalf("only the name of what was captured is kept: %v", login.Captured)
	}
	raw, _ := json.Marshal(data.Steps[1])
	if strings.Contains(string(raw), "Bearer tok-secret-value") {
		t.Fatal("an Authorization header must never be kept, even one built from a captured value")
	}
	if login.Phases == nil || login.Phases.Wait < 0 {
		t.Fatalf("where the time went: %+v", login.Phases)
	}
	if big := data.Steps[2].Response; !big.Truncated || len(big.Body) != maxResponseBodyKept || big.BodyBytes != maxResponseBodyKept+500 {
		t.Fatalf("a long body is cut, and says how long it was: %+v", big)
	}
	if img := data.Steps[3].Response; img.Body != "" || !strings.Contains(img.Note, "image/png") {
		t.Fatalf("a binary body is not shown, and says why: %+v", img)
	}
	if data.Tx <= 0 || data.Tx+1 < float64(out.Result.DurationMs) {
		t.Fatalf("the transaction time is the time of the requests together, with a decimal: %.1f vs %d", data.Tx, out.Result.DurationMs)
	}

	// turned off, only the outcome is kept
	off := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps[:1], "api_bodies": false}})
	var d2 struct {
		Steps []apiStepResult `json:"api_steps"`
	}
	_ = json.Unmarshal(off.Result.Data, &d2)
	if d2.Steps[0].Request != nil || d2.Steps[0].Response != nil || !d2.Steps[0].OK {
		t.Fatalf("with api_bodies off no request or response is kept: %+v", d2.Steps[0])
	}
}

func TestAPICompletionOfAFlowThatAllWorks(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "ok") }))
	defer srv.Close()
	steps := []any{map[string]any{"url": srv.URL}, map[string]any{"url": srv.URL + "/b"}}
	out := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps}})
	var d struct {
		Completion float64 `json:"completion_pct"`
		Passed     int     `json:"steps_passed"`
	}
	_ = json.Unmarshal(out.Result.Data, &d)
	if out.Result.Status != "passed" || d.Completion != 100 || d.Passed != 2 {
		t.Fatalf("a flow that works is 100 per cent: %+v %s", d, out.Result.Status)
	}
}

// One clock: the run's time, the transaction time and the phases of each step agree.
func TestAPITimesAgree(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(30 * time.Millisecond)
		w.Write([]byte(`{"ok":true}`))
	}))
	steps := []any{map[string]any{"name": "a", "url": srv.URL}, map[string]any{"name": "b", "url": srv.URL + "/b"}}
	out := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps}})
	var d struct {
		Steps []struct {
			Ms     float64 `json:"ms"`
			Phases struct {
				DNS      float64 `json:"dns_ms"`
				Connect  float64 `json:"connect_ms"`
				TLS      float64 `json:"tls_ms"`
				Wait     float64 `json:"wait_ms"`
				Download float64 `json:"download_ms"`
			} `json:"phases"`
		} `json:"api_steps"`
		Transaction float64 `json:"transaction_ms"`
	}
	if err := json.Unmarshal(out.Result.Data, &d); err != nil {
		t.Fatal(err)
	}
	if diff := float64(out.Result.DurationMs) - d.Transaction; diff > 1 || diff < -1 {
		t.Errorf("the run took %d ms but the transaction time is %v ms", out.Result.DurationMs, d.Transaction)
	}
	if d.Transaction < 60 {
		t.Errorf("two requests of 30 ms each took %v ms", d.Transaction)
	}
	var sum float64
	for i, s := range d.Steps {
		sum += s.Ms
		parts := s.Phases
		if got := parts.DNS + parts.Wait + parts.Download + parts.Connect + parts.TLS; got-s.Ms > 1.5 || s.Ms-got > 1.5 {
			t.Errorf("step %d: phases add up to %v ms but the step took %v ms: %+v", i, got, s.Ms, parts)
		}
	}
	if sum-d.Transaction > 2 || d.Transaction-sum > 2 {
		t.Errorf("the steps add up to %v ms, the transaction time is %v ms", sum, d.Transaction)
	}
	srv.Close()
	// a server that takes the connection and drops it 20 ms later: the request fails, and it measurably took time (a refused
	// connection on the loopback can fail in well under the 0.1 ms the time is rounded to)
	drop, _ := net.Listen("tcp", "127.0.0.1:0")
	defer drop.Close()
	go func() {
		for {
			c, err := drop.Accept()
			if err != nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
			c.Close()
		}
	}()
	down := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": []any{map[string]any{"name": "gone", "url": "http://" + drop.Addr().String()}}}})
	var dd struct {
		Transaction float64 `json:"transaction_ms"`
	}
	json.Unmarshal(down.Result.Data, &dd)
	if down.Result.Status != "failed" || dd.Transaction <= 0 {
		t.Errorf("a request that failed still took time: status %s, transaction %v ms", down.Result.Status, dd.Transaction)
	}
}

// An OAuth login answers with an access token, and a step that uses it sends it on: none of it may be kept for the run page.
func TestAPIDoesNotKeepTokens(t *testing.T) {
	const access = "ya29.a0AfH6SMBx-access-token-value-12345"
	const refresh = "1//0gRefreshTokenValue-67890"
	const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/token" {
			fmt.Fprintf(w, `{"access_token":%q,"refresh_token":%q,"token_type":"Bearer","expires_in":3600,"id_token":%q,"note":"x"}`, access, refresh, jwt)
			return
		}
		fmt.Fprintf(w, `{"ok":true,"echo":%q,"user":{"id":7,"name":"ana"}}`, r.URL.Query().Get("t"))
	}))
	defer srv.Close()
	steps := []any{
		map[string]any{"name": "login", "method": "POST", "url": srv.URL + "/token", "body": "grant_type=client_credentials&client_id=abc&client_secret=hunter2hunter2",
			"headers":    map[string]any{"Content-Type": "application/x-www-form-urlencoded"},
			"assertions": []any{map[string]any{"kind": "json", "name": "$.access_token", "op": "exists"}},
			"capture":    map[string]any{"access_token": "json $.access_token"}},
		map[string]any{"name": "me", "url": srv.URL + "/me?t={{access_token}}", "headers": map[string]any{"Authorization": "Bearer {{access_token}}"}},
	}
	o := runAPI(context.Background(), Check{Type: "api", Config: map[string]any{"steps": steps}})
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	raw := string(o.Result.Data)
	for _, secret := range []string{access, refresh, jwt, "hunter2hunter2", "c2lnbmF0dXJl"} {
		if strings.Contains(raw, secret) {
			t.Fatalf("%q was kept in the result: %s", secret, raw)
		}
	}
	for _, kept := range []string{"token_type", "Bearer", "3600", `\"name\":\"ana\"`, "client_id=abc", "grant_type=client_credentials"} {
		if !strings.Contains(raw, kept) {
			t.Fatalf("%q should still be shown: %s", kept, raw)
		}
	}
}

func TestPingJitterIsTheMeanChangeBetweenConsecutiveRepliesAndStdevIsKeptApart(t *testing.T) {
	out := "PING x (1.2.3.4) 56(84) bytes of data.\n" +
		"64 bytes from 1.2.3.4: icmp_seq=1 ttl=56 time=10.0 ms\n" +
		"64 bytes from 1.2.3.4: icmp_seq=2 ttl=56 time=14.0 ms\n" +
		"64 bytes from 1.2.3.4: icmp_seq=3 ttl=56 time=12.0 ms\n" +
		"\n--- x ping statistics ---\n3 packets transmitted, 3 received, 0% packet loss, time 600ms\n" +
		"rtt min/avg/max/mdev = 10.000/12.000/14.000/1.633 ms\n"
	s, err := parsePing(out)
	if err != nil || !s.HasJitter || s.JitterMs != 3 { // (|14-10| + |12-14|) / 2
		t.Fatalf("%+v %v", s, err)
	}
	var d map[string]any
	_ = json.Unmarshal(pingData(s), &d)
	if d["jitter_ms"] != 3.0 || d["stdev_ms"] != 1.633 {
		t.Fatalf("%v", d)
	}
}

func TestAPingThatPrintsNoPerReplyTimesReportsNoJitterRatherThanZero(t *testing.T) {
	// busybox ping: a summary without a deviation, and no way to know the spread
	s, err := parsePing("--- x ping statistics ---\n3 packets transmitted, 3 packets received, 0% packet loss\nround-trip min/avg/max = 10.0/12.0/14.0 ms\n")
	if err != nil || s.HasJitter {
		t.Fatalf("%+v %v", s, err)
	}
	var d map[string]any
	_ = json.Unmarshal(pingData(s), &d)
	if _, has := d["jitter_ms"]; has {
		t.Fatalf("an unknown jitter must not be reported as 0: %v", d)
	}
}
