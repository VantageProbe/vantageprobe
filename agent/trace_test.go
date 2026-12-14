package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"sync"
	"testing"
)

var tpRe = regexp.MustCompile(`^00-([0-9a-f]{32})-([0-9a-f]{16})-01$`)

func TestTraceparentFormat(t *testing.T) {
	id := newTraceID()
	a, b := traceparent(id), traceparent(id)
	ma, mb := tpRe.FindStringSubmatch(a), tpRe.FindStringSubmatch(b)
	if ma == nil || mb == nil || ma[1] != id || mb[1] != id || ma[2] == mb[2] {
		t.Fatalf("same trace, new span each time: %s %s", a, b)
	}
}

func TestHTTPAndAPISendTraceparentOnlyWhenAsked(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Header.Get("traceparent"))
		mu.Unlock()
		w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()
	ctx := context.Background()
	o := runHTTP(ctx, Check{Target: srv.URL, Config: map[string]any{"traceparent": true}})
	var d map[string]any
	json.Unmarshal(o.Result.Data, &d)
	m := tpRe.FindStringSubmatch(seen[0])
	if m == nil || d["trace_id"] != m[1] {
		t.Fatalf("the header and the reported trace id must agree: %q %v", seen[0], d["trace_id"])
	}
	runHTTP(ctx, Check{Target: srv.URL, Config: map[string]any{}})
	if seen[1] != "" {
		t.Fatalf("no header unless asked: %q", seen[1])
	}
	seen = nil
	steps := []any{map[string]any{"name": "a", "url": srv.URL}, map[string]any{"name": "b", "url": srv.URL}}
	o = runAPI(ctx, Check{Config: map[string]any{"steps": steps, "traceparent": true}})
	json.Unmarshal(o.Result.Data, &d)
	m1, m2 := tpRe.FindStringSubmatch(seen[0]), tpRe.FindStringSubmatch(seen[1])
	if m1 == nil || m2 == nil || m1[1] != m2[1] || m1[2] == m2[2] || d["trace_id"] != m1[1] {
		t.Fatalf("one trace for the run, one span per request: %v %v %v", seen, d["trace_id"], o.Result.Status)
	}
}

func TestBrowserConfigCarriesTheTraceparent(t *testing.T) {
	dir := t.TempDir()
	p, err := writeNetConfig(dir, 31, Check{Config: map[string]any{"_traceparent": "00-" + newTraceID() + "-0123456789abcdef-01"}})
	if err != nil || p == "" {
		t.Fatalf("%q %v", p, err)
	}
	b := readFile(p)
	if !regexp.MustCompile(`"extraHTTPHeaders":\{"traceparent":"00-[0-9a-f]{32}-0123456789abcdef-01"\}`).MatchString(b) {
		t.Fatalf("%s", b)
	}
}
