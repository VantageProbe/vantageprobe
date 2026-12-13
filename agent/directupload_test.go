package main

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func writeTarGz(t *testing.T, files map[string]string) string {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "ev-*.tar.gz")
	if err != nil {
		t.Fatal(err)
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	for n, c := range files {
		_ = tw.WriteHeader(&tar.Header{Name: n, Mode: 0o644, Size: int64(len(c)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(c))
	}
	tw.Close()
	gz.Close()
	f.Close()
	return f.Name()
}

func TestUnpackEvidenceSkipsUnsafeAndHiddenNames(t *testing.T) {
	arc := writeTarGz(t, map[string]string{
		"html/index.html": "<h1>x</h1>",
		"../escape.txt":   "no",
		".hidden/a.txt":   "no",
		"shot-1.png":      "PNG",
	})
	dir := t.TempDir()
	got, err := unpackEvidence(arc, dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, f := range got {
		names = append(names, f.Name)
	}
	// "../escape.txt" is cleaned to a file inside dir; it must never land outside it
	want := "escape.txt,html/index.html,shot-1.png"
	if strings.Join(names, ",") != want {
		t.Fatalf("files = %v, want %s", names, want)
	}
	if _, err := os.Stat(filepath.Join(dir, "..", "escape.txt")); err == nil {
		t.Fatal("a file escaped the folder")
	}
}

// A control plane and an object store in one server: plan hands out links, PUTs land in `store`, done checks them.
func directServer(t *testing.T, directOn bool, failPut bool) (*httptest.Server, *Agent, map[string][]byte, *int) {
	t.Helper()
	store := map[string][]byte{}
	doneCalls := 0
	var mu sync.Mutex
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/artifacts/plan"):
			if !directOn {
				_ = json.NewEncoder(w).Encode(map[string]any{"direct": false})
				return
			}
			var in struct {
				Files []plannedFile `json:"files"`
			}
			_ = json.NewDecoder(r.Body).Decode(&in)
			var ups []map[string]any
			for _, f := range in.Files {
				gz := strings.HasSuffix(f.Name, ".html")
				ups = append(ups, map[string]any{"name": f.Name, "gzip": gz, "url": srv.URL + "/store/" + f.Name})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"direct": true, "uploads": ups})
		case strings.HasPrefix(r.URL.Path, "/store/"):
			if failPut {
				w.WriteHeader(403)
				return
			}
			b, _ := io.ReadAll(r.Body)
			if r.ContentLength != int64(len(b)) {
				w.WriteHeader(411)
				return
			}
			mu.Lock()
			store[strings.TrimPrefix(r.URL.Path, "/store/")] = b
			mu.Unlock()
		case strings.HasSuffix(r.URL.Path, "/artifacts/done"):
			doneCalls++
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	a := &Agent{controlURL: srv.URL, token: "t", api: srv.Client()}
	return srv, a, store, &doneCalls
}

func TestUploadDirectSendsEachFileCompressedWhenAsked(t *testing.T) {
	_, a, store, done := directServer(t, true, false)
	arc := writeTarGz(t, map[string]string{"html/index.html": strings.Repeat("a", 5000), "shot-1.png": "PNG"})
	if err := a.uploadDirect(t.Context(), 7, arc); err != nil {
		t.Fatal(err)
	}
	if *done != 1 {
		t.Fatalf("done calls = %d", *done)
	}
	if string(store["shot-1.png"]) != "PNG" {
		t.Fatalf("png = %q", store["shot-1.png"])
	}
	zr, err := gzip.NewReader(strings.NewReader(string(store["html/index.html"])))
	if err != nil {
		t.Fatalf("html was not compressed: %v", err)
	}
	b, _ := io.ReadAll(zr)
	if string(b) != strings.Repeat("a", 5000) {
		t.Fatal("html changed in transit")
	}
}

func TestUploadDirectReportsWhenNotSupported(t *testing.T) {
	_, a, _, done := directServer(t, false, false)
	err := a.uploadDirect(t.Context(), 7, writeTarGz(t, map[string]string{"a.png": "x"}))
	if err != errNoDirect {
		t.Fatalf("err = %v", err)
	}
	if *done != 0 {
		t.Fatal("done must not be called")
	}
}

func TestUploadDirectFailsWithoutDoneWhenAStoreRefuses(t *testing.T) {
	_, a, _, done := directServer(t, true, true)
	err := a.uploadDirect(t.Context(), 7, writeTarGz(t, map[string]string{"a.png": "x"}))
	if err == nil || *done != 0 {
		t.Fatalf("err = %v, done = %d", err, *done)
	}
}
