package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func sumSteps(m map[string]int64) (n int64) {
	for _, v := range m {
		n += v
	}
	return
}

// The phases of a request add up to its time: nothing is counted twice, and no step stands for the whole.
func TestHTTPPhasesAddUpToTheTotal(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(60 * time.Millisecond) // the server thinks
		w.Header().Set("Content-Length", "200000")
		w.WriteHeader(200)
		w.Write(make([]byte, 200000))
	})
	mux.HandleFunc("/go", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(25 * time.Millisecond)
		http.Redirect(w, r, "/slow", http.StatusFound)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	for name, path := range map[string]string{"direct": "/slow", "through a redirect": "/go"} {
		out := runHTTP(context.Background(), Check{Type: "http", Target: srv.URL + path, Config: map[string]any{}})
		if out.Result.Status != "passed" {
			t.Fatalf("%s: %s", name, out.Result.Error)
		}
		st := out.Result.Steps
		if _, bad := st["total"]; bad {
			t.Errorf("%s: a step named total stands for the whole: %+v", name, st)
		}
		if _, bad := st["ttfb"]; bad {
			t.Errorf("%s: ttfb overlaps the phases it is made of: %+v", name, st)
		}
		if got := sumSteps(st); got != out.Result.DurationMs {
			t.Errorf("%s: the phases add up to %d ms, the request took %d ms: %+v", name, got, out.Result.DurationMs, st)
		}
		if st["wait"] < 50 {
			t.Errorf("%s: the server's 60 ms should show as wait: %+v", name, st)
		}
		if st["connect"] == 0 && st["dns"] == 0 && st["connect"]+st["dns"]+st["wait"] == 0 {
			t.Errorf("%s: nothing measured: %+v", name, st)
		}
	}
	via := runHTTP(context.Background(), Check{Type: "http", Target: srv.URL + "/go", Config: map[string]any{}})
	if via.Result.Steps["redirects"] < 20 {
		t.Errorf("the 25 ms spent on the first hop should show as redirects: %+v", via.Result.Steps)
	}
	var data map[string]any
	if err := json.Unmarshal(via.Result.Data, &data); err != nil {
		t.Fatal(err)
	}
	if v, ok := data["ttfb_ms"].(float64); !ok || int64(v) < via.Result.Steps["redirects"] {
		t.Errorf("ttfb_ms is the time to the first byte of the answer, redirects included: %v", data["ttfb_ms"])
	}
}
