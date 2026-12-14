package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func redirectServer(t *testing.T) *httptest.Server {
	mux := http.NewServeMux()
	mux.HandleFunc("/old", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(30 * time.Millisecond)
		http.Redirect(w, r, "/step2", http.StatusMovedPermanently)
	})
	mux.HandleFunc("/step2", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(20 * time.Millisecond)
		http.Redirect(w, r, "/home", http.StatusFound)
	})
	mux.HandleFunc("/home", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "welcome") })
	mux.HandleFunc("/loop", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/loop", http.StatusFound) })
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func TestHTTPCheckWritesDownTheRedirectChain(t *testing.T) {
	srv := redirectServer(t)
	out := runHTTP(context.Background(), Check{Type: "http", Target: srv.URL + "/old", Config: map[string]any{}})
	if out.Result.Status != "passed" {
		t.Fatalf("%+v", out.Result)
	}
	var d struct {
		FinalURL  string `json:"final_url"`
		Status    int    `json:"status_code"`
		Redirects struct {
			Hops  []redirectHop `json:"hops"`
			Count int           `json:"count"`
			Total int64         `json:"total_ms"`
		} `json:"redirects"`
	}
	if err := json.Unmarshal(out.Result.Data, &d); err != nil {
		t.Fatal(err)
	}
	if d.Status != 200 || d.FinalURL != srv.URL+"/home" || d.Redirects.Count != 2 || len(d.Redirects.Hops) != 2 {
		t.Fatalf("%+v", d)
	}
	h := d.Redirects.Hops
	if h[0].Status != 301 || h[0].From != srv.URL+"/old" || h[0].To != srv.URL+"/step2" || h[0].Ms < 25 {
		t.Fatalf("first hop: %+v", h[0])
	}
	if h[1].Status != 302 || h[1].From != srv.URL+"/step2" || h[1].To != srv.URL+"/home" || h[1].Ms < 15 {
		t.Fatalf("second hop: %+v", h[1])
	}
	if d.Redirects.Total != h[0].Ms+h[1].Ms {
		t.Fatalf("the total is the sum of the hops: %+v", d.Redirects)
	}
}

func TestHTTPCheckWithoutRedirectsHasNoChain(t *testing.T) {
	srv := redirectServer(t)
	out := runHTTP(context.Background(), Check{Type: "http", Target: srv.URL + "/home", Config: map[string]any{}})
	var d map[string]any
	json.Unmarshal(out.Result.Data, &d)
	if _, ok := d["redirects"]; ok || out.Result.Status != "passed" {
		t.Fatalf("%v %+v", d, out.Result)
	}
}

func TestARedirectLoopStopsAndFails(t *testing.T) {
	srv := redirectServer(t)
	out := runHTTP(context.Background(), Check{Type: "http", Target: srv.URL + "/loop", Config: map[string]any{}})
	if out.Result.Status != "failed" || out.Result.Error == "" {
		t.Fatalf("a loop must end in a failure, not hang: %+v", out.Result)
	}
}
