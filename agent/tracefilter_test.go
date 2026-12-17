package main

import (
	"archive/zip"
	"encoding/base64"
	"html"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func makeZip(t *testing.T, path string, files map[string][]byte) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for n, b := range files {
		w, _ := zw.Create(n)
		w.Write(b)
	}
	zw.Close()
	f.Close()
}

func readZip(t *testing.T, path string) map[string]string {
	t.Helper()
	zr, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	out := map[string]string{}
	for _, f := range zr.File {
		rc, _ := f.Open()
		b, _ := io.ReadAll(rc)
		rc.Close()
		out[f.Name] = string(b)
	}
	return out
}

// A run that was given secrets keeps its trace, with every value replaced in the trace's text; pictures and other binary parts are left out
// because a secret cannot be found inside them.
func TestTraceZipIsScrubbedNotDropped(t *testing.T) {
	secret := "hunter2-secret"
	dir := t.TempDir()
	src := filepath.Join(dir, "trace.zip")
	jpeg := append([]byte{0xff, 0xd8, 0xff, 0xe0}, []byte(secret)...)
	makeZip(t, src, map[string][]byte{
		"trace.trace":      []byte(`{"type":"before","params":{"value":"` + secret + `"}}` + "\n" + `{"url":"https://x/?p=` + url.QueryEscape(secret+"&x") + `"}`),
		"trace.network":    []byte(`{"auth":"Basic ` + base64.StdEncoding.EncodeToString([]byte(secret)) + `"}`),
		"snapshot.html":    []byte(`<input value="` + html.EscapeString(secret+"<>") + `">` + secret + "<>"),
		"resources/a.jpeg": jpeg,
		"resources/blob":   {0x00, 0x01, 0x02},
	})
	dst := filepath.Join(dir, "out.zip")
	dropped, err := scrubTraceZip(src, dst, []string{secret, secret + "&x", secret + "<>", "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if dropped != 2 {
		t.Fatalf("dropped %d, want the picture and the binary blob", dropped)
	}
	got := readZip(t, dst)
	if len(got) != 3 {
		t.Fatalf("kept %d entries: %v", len(got), got)
	}
	for name, body := range got {
		for _, f := range secretForms(secret) {
			if strings.Contains(body, f) {
				t.Errorf("%s still holds %q", name, f)
			}
		}
		if strings.Contains(body, html.EscapeString(secret)) {
			t.Errorf("%s still holds the HTML-escaped secret", name)
		}
	}
	if !strings.Contains(got["trace.trace"], `"type":"before"`) {
		t.Errorf("the trace's own structure is gone: %s", got["trace.trace"])
	}
}

// A trace that cannot be rewritten is deleted, never left behind unchecked; the rest of the run is kept.
func TestRunTracesThatCannotBeScrubbedAreDeleted(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "html", "data"), 0o755)
	good := filepath.Join(dir, "html", "data", "ab12.zip")
	bad := filepath.Join(dir, "trace.zip")
	makeZip(t, good, map[string][]byte{"trace.trace": []byte("password=hunter2-secret")})
	os.WriteFile(bad, []byte("not a zip, but could hold hunter2-secret"), 0o644)
	os.WriteFile(filepath.Join(dir, "html", "index.html"), []byte("<html>"), 0o644)
	scrubRunTraces(dir, []string{"hunter2-secret"})
	if _, err := os.Stat(bad); err == nil {
		t.Error("the unreadable archive was kept")
	}
	if got := readZip(t, good)["trace.trace"]; got != "password=***" {
		t.Errorf("good archive = %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "html", "index.html")); err != nil {
		t.Error("the report was removed")
	}
	if _, err := os.Stat(good + ".scrubbing"); err == nil {
		t.Error("a temp file was left")
	}
}

func TestScrubOutputHidesBase64Forms(t *testing.T) {
	v := "hunter2-secret"
	enc := base64.StdEncoding.EncodeToString([]byte(v))
	out := scrubOutput(runOutput{Result: Result{Error: "Authorization: Basic " + enc + " and " + v}}, map[string]string{"0": v})
	if strings.Contains(out.Result.Error, enc) || strings.Contains(out.Result.Error, v) {
		t.Fatalf("secret left in %q", out.Result.Error)
	}
}
