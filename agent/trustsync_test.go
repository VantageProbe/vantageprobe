package main

import (
	"context"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// The team's certificate store: a CA added in the control plane is trusted by the next check, an
// unchanged set costs a 304, a store emptied again stops trusting it, and what was fetched is kept
// for the next start.
func TestTrustFromControlPlaneStore(t *testing.T) {
	site := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer site.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: site.Certificate().Raw})

	var body atomic.Value
	body.Store(caPEM)
	var calls, notModified atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/v1/agent/trust" || r.Header.Get("Authorization") != "Bearer tok" {
			http.NotFound(w, r)
			return
		}
		b := body.Load().([]byte)
		etag := `"` + string(rune('a'+len(b)%26)) + `"`
		if r.Header.Get("If-None-Match") == etag {
			notModified.Add(1)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", etag)
		w.Write(b)
	}))
	defer cp.Close()

	t.Cleanup(resetTrust)
	t.Setenv("EXTRA_CA_CERTS", "")
	resetTrust()
	dir := t.TempDir()
	setupTrust(dir)
	check := Check{Target: site.URL, Config: map[string]any{}}
	if out := runHTTP(context.Background(), check); out.Result.Status != "failed" {
		t.Fatalf("not trusted before the store has it: %+v", out.Result)
	}

	a := &Agent{controlURL: cp.URL, token: "tok"}
	etag, err := a.trustSyncOnce(context.Background(), "")
	if err != nil || etag == "" {
		t.Fatalf("sync: %q %v", etag, err)
	}
	if out := runHTTP(context.Background(), check); out.Result.Status != "passed" {
		t.Fatalf("the store's CA must be trusted by the next check: %+v", out.Result)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "ca-controlplane.pem")); err != nil || !strings.Contains(string(b), "BEGIN CERTIFICATE") {
		t.Fatalf("kept for the next start: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "ca-extra.pem")); err != nil || string(b) != string(caPEM) {
		t.Fatalf("written for subprocesses: %v", err)
	}
	if env := strings.Join(subprocessEnv(), "\n"); !strings.Contains(env, "NODE_EXTRA_CA_CERTS=") {
		t.Fatal("browser tests and npm are pointed at the file")
	}

	// unchanged: a 304, nothing rewritten
	if e2, err := a.trustSyncOnce(context.Background(), etag); err != nil || e2 != etag || notModified.Load() != 1 {
		t.Fatalf("unchanged poll: %q %v %d", e2, err, notModified.Load())
	}

	// a restart takes what was kept before the control plane answers
	resetTrust()
	setupTrust(dir)
	if out := runHTTP(context.Background(), check); out.Result.Status != "passed" {
		t.Fatalf("trusted at start from the kept copy: %+v", out.Result)
	}

	// the store emptied: no longer trusted, and the kept copy is gone
	body.Store([]byte{})
	if _, err := a.trustSyncOnce(context.Background(), etag); err != nil {
		t.Fatal(err)
	}
	if out := runHTTP(context.Background(), check); out.Result.Status != "failed" {
		t.Fatalf("a CA taken out of the store must stop being trusted: %+v", out.Result)
	}
	if _, err := os.Stat(filepath.Join(dir, "ca-controlplane.pem")); !os.IsNotExist(err) {
		t.Fatalf("kept copy removed: %v", err)
	}

	// junk is refused and changes nothing
	body.Store([]byte("not a certificate"))
	if _, err := a.trustSyncOnce(context.Background(), ""); err == nil {
		t.Fatal("junk from the control plane is refused")
	}

	// an older control plane without the store: said once, not an error that stops anything
	old := &Agent{controlURL: cp.URL, token: "other"}
	if _, err := old.trustSyncOnce(context.Background(), ""); err != errOldControlPlane {
		t.Fatalf("404 means an older control plane: %v", err)
	}
}
