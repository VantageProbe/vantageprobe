//go:build linux

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHTTPCheckReportsTCPNumbers(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "ok") }))
	defer srv.Close()
	out := runHTTP(t.Context(), Check{Type: "http", Target: srv.URL})
	var d map[string]any
	if err := json.Unmarshal(out.Result.Data, &d); err != nil {
		t.Fatal(err)
	}
	tcp, ok := d["tcp"].(map[string]any)
	if !ok {
		t.Fatalf("no tcp numbers in %s", out.Result.Data)
	}
	for _, k := range []string{"rtt_ms", "retransmits", "segments_out", "out_of_order", "connection_reused"} {
		if _, ok := tcp[k]; !ok {
			t.Errorf("missing %s: %v", k, tcp)
		}
	}
	if tcp["retransmits"].(float64) != 0 {
		t.Errorf("loopback should not resend: %v", tcp)
	}
	if d["probe"] != nil {
		t.Error("probe is added by execute, not runHTTP")
	}
}
