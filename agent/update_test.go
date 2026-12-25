package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestVersionNewer(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want bool
	}{{"1.2.3", "1.2.2", true}, {"1.2.3", "1.2.3", false}, {"1.10.0", "1.9.9", true}, {"v2.0.0", "1.9.9", true}, {"0.3.0", "0.3.0-dev", true}, {"0.3.0-dev", "0.3.0", false}, {"0.3.1-rc1", "0.3.0", true}, {"1.0.0", "garbage", false}} {
		if got := versionNewer(tc.a, tc.b); got != tc.want {
			t.Errorf("versionNewer(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
	}
}

// buildAgent compiles the agent with a given release version, to a file name in dir.
func buildAgent(t *testing.T, dir, ver string) string {
	t.Helper()
	out := filepath.Join(dir, "vantageprobe-agent-"+ver)
	if runtime.GOOS == "windows" {
		out += ".exe"
	}
	if b, err := exec.Command("go", "build", "-ldflags", "-X main.version="+ver, "-o", out, ".").CombinedOutput(); err != nil {
		t.Fatalf("build %s: %v\n%s", ver, err, b)
	}
	return out
}

// release serves LATEST, SHA256SUMS and the archive for this platform, built from a real agent
// binary.
type release struct {
	srv     *httptest.Server
	latest  string
	archive []byte
	sum     string
	hits    map[string]int
}

func newRelease(t *testing.T, binary, latest string) *release {
	t.Helper()
	exeName := "vantageprobe-agent"
	if runtime.GOOS == "windows" {
		exeName += ".exe"
	}
	body, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if runtime.GOOS == "windows" {
		zw := zip.NewWriter(&buf)
		w, _ := zw.Create(exeName)
		_, _ = w.Write(body)
		_ = zw.Close()
	} else {
		gz, _ := gzip.NewWriterLevel(&buf, gzip.NoCompression) // which takes the race detector ten seconds per release otherwise
		tw := tar.NewWriter(gz)
		_ = tw.WriteHeader(&tar.Header{Name: exeName, Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(body)
		_ = tw.Close()
		_ = gz.Close()
	}
	sum := sha256.Sum256(buf.Bytes())
	r := &release{latest: latest, archive: buf.Bytes(), sum: hex.EncodeToString(sum[:]), hits: map[string]int{}}
	u := &updater{goos: runtime.GOOS, goarch: runtime.GOARCH}
	r.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.hits[strings.TrimPrefix(req.URL.Path, "/")]++
		switch strings.TrimPrefix(req.URL.Path, "/") {
		case "LATEST":
			fmt.Fprintln(w, r.latest)
		case "SHA256SUMS":
			fmt.Fprintf(w, "%s  %s\n%s  other-file.zip\n", r.sum, u.assetName(), strings.Repeat("0", 64))
		case u.assetName():
			_, _ = w.Write(r.archive)
		default:
			http.NotFound(w, req)
		}
	}))
	t.Cleanup(r.srv.Close)
	return r
}

func versionOf(t *testing.T, exe string) string {
	t.Helper()
	out, err := exec.Command(exe, "--version").CombinedOutput()
	if err != nil {
		t.Fatalf("%s --version: %v %s", exe, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestSelfUpdateReplacesTheBinaryAndRefusesBadReleases(t *testing.T) {
	t.Setenv("UPDATE_PUBLIC_KEY", "") // these releases are unsigned; a key in the environment (the release job has one) would refuse them
	dir := t.TempDir()
	oldBin, newBin := buildAgent(t, dir, "1.0.0"), buildAgent(t, dir, "1.1.0")
	ctx := t.Context()
	target := filepath.Join(dir, "installed-agent")
	if runtime.GOOS == "windows" {
		target += ".exe"
	}
	reset := func() {
		b, _ := os.ReadFile(oldBin)
		_ = os.Remove(target)
		_ = os.Remove(target + ".old")
		if err := os.WriteFile(target, b, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mk := func(rel *release, current string) *updater {
		return &updater{base: rel.srv.URL, client: rel.srv.Client(), exe: target, current: current, goos: runtime.GOOS, goarch: runtime.GOARCH}
	}

	// not newer: nothing is downloaded
	reset()
	rel := newRelease(t, newBin, "1.0.0")
	if _, applied, err := mk(rel, "1.0.0").check(ctx); err != nil || applied || rel.hits[(&updater{goos: runtime.GOOS, goarch: runtime.GOARCH}).assetName()] != 0 {
		t.Fatalf("same version must not download: applied=%v err=%v hits=%v", applied, err, rel.hits)
	}
	// a development build is left alone
	rel = newRelease(t, newBin, "1.1.0")
	if _, applied, _ := mk(rel, "1.0.0-dev").check(ctx); applied {
		t.Fatal("a -dev build must not be replaced")
	}
	// newer: replaced, the old one is kept, and the new one runs at the new version
	v, applied, err := mk(rel, "1.0.0").check(ctx)
	if err != nil || !applied || v != "1.1.0" {
		t.Fatalf("update: %q %v %v", v, applied, err)
	}
	if got := versionOf(t, target); !strings.Contains(got, "1.1.0") {
		t.Fatalf("installed agent reports %q", got)
	}
	if got := versionOf(t, target+".old"); !strings.Contains(got, "1.0.0") {
		t.Fatalf("the previous agent should be kept: %q", got)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".vantageprobe-update-*")); len(left) != 0 {
		t.Fatalf("temporary files left behind: %v", left)
	}

	// a tampered archive is refused and the installed agent is untouched
	reset()
	rel = newRelease(t, newBin, "1.1.0")
	rel.archive = append([]byte{}, rel.archive...)
	rel.archive[len(rel.archive)/2] ^= 0xff
	if _, applied, err := mk(rel, "1.0.0").check(ctx); err == nil || applied || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("tampered archive: applied=%v err=%v", applied, err)
	}
	if got := versionOf(t, target); !strings.Contains(got, "1.0.0") {
		t.Fatalf("a refused update must leave the agent alone: %q", got)
	}
	// a release whose binary reports another version than LATEST is refused
	reset()
	rel = newRelease(t, oldBin, "1.1.0") // LATEST says 1.1.0 but the archive holds 1.0.0
	if _, applied, err := mk(rel, "0.9.0").check(ctx); err == nil || applied || !strings.Contains(err.Error(), "different version") {
		t.Fatalf("mismatched version: applied=%v err=%v", applied, err)
	}
	// nothing listed in SHA256SUMS for this platform
	reset()
	rel = newRelease(t, newBin, "1.1.0")
	rel.srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "SHA256SUMS") {
			fmt.Fprintln(w, strings.Repeat("0", 64)+"  something-else.zip")
			return
		}
		fmt.Fprintln(w, "1.1.0")
	})
	if _, applied, err := mk(rel, "1.0.0").check(ctx); err == nil || applied || !strings.Contains(err.Error(), "not listed") {
		t.Fatalf("unlisted asset: applied=%v err=%v", applied, err)
	}
	// the server is down: an error, nothing changes
	reset()
	rel = newRelease(t, newBin, "1.1.0")
	rel.srv.Close()
	if _, applied, err := mk(rel, "1.0.0").check(ctx); err == nil || applied {
		t.Fatalf("unreachable release: applied=%v err=%v", applied, err)
	}
}

// The real thing: a running endpoint agent finds a newer release, replaces its own executable, and
// exits cleanly so a supervisor
// can start the new one. On Windows this is the case that matters (a running executable cannot be
// overwritten).
func TestRunningAgentUpdatesItselfAndExits(t *testing.T) {
	t.Setenv("UPDATE_PUBLIC_KEY", "") // these releases are unsigned; a key in the environment (the release job has one) would refuse them
	dir := t.TempDir()
	oldBin, newBin := buildAgent(t, dir, "2.0.0"), buildAgent(t, dir, "2.1.0")
	rel := newRelease(t, newBin, "2.1.0")
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, `{"error":"down"}`, 503) })) // check-ins fail: updating must not depend on them
	defer cp.Close()

	cmd := exec.Command(oldBin)
	cmd.Env = append(os.Environ(), "AGENT_MODE=endpoint", "CONTROL_URL="+cp.URL, "AUTO_UPDATE=true", "UPDATE_BASE="+rel.srv.URL, "UPDATE_START_DELAY_SECONDS=1", "UPDATE_INTERVAL_SECONDS=3600",
		"ENDPOINT_STATE="+filepath.Join(dir, "state.json"), "ENROLL_TOKEN=enr_x", "HOME="+dir, "APPDATA="+dir)
	var logs bytes.Buffer
	cmd.Stdout, cmd.Stderr = &logs, &logs
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the agent should exit cleanly after updating: %v\n%s", err, logs.String())
		}
	case <-time.After(60 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("the agent did not update and exit in time\n%s", logs.String())
	}
	if !strings.Contains(logs.String(), "installed 2.1.0 (was 2.0.0)") {
		t.Fatalf("log: %s", logs.String())
	}
	if got := versionOf(t, oldBin); !strings.Contains(got, "2.1.0") {
		t.Fatalf("the executable should now be 2.1.0, it reports %q", got)
	}
}

func TestSelfUpdateRequiresTheReleaseSignatureWhenAKeyIsSet(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	_, otherPriv, _ := ed25519.GenerateKey(nil)
	key := base64.StdEncoding.EncodeToString(pub)
	u := &updater{goos: runtime.GOOS, goarch: runtime.GOARCH}
	sums := fmt.Sprintf("%s  %s\n", strings.Repeat("a", 64), u.assetName())
	sign := func(k ed25519.PrivateKey, msg string) string {
		return base64.StdEncoding.EncodeToString(ed25519.Sign(k, []byte(msg)))
	}
	serve := func(sig string) *updater {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch strings.TrimPrefix(r.URL.Path, "/") {
			case "LATEST":
				fmt.Fprintln(w, "9.9.9")
			case "SHA256SUMS":
				fmt.Fprint(w, sums)
			case "SHA256SUMS.ed25519":
				if sig == "" {
					http.NotFound(w, r)
					return
				}
				fmt.Fprint(w, sig)
			default:
				http.NotFound(w, r) // the archive: only reached when the signature passed
			}
		}))
		t.Cleanup(srv.Close)
		return &updater{base: srv.URL, client: srv.Client(), exe: filepath.Join(t.TempDir(), "agent"), current: "1.0.0", goos: runtime.GOOS, goarch: runtime.GOARCH}
	}
	t.Setenv("UPDATE_PUBLIC_KEY", key)
	ctx := context.Background()
	for name, c := range map[string]struct {
		sig  string
		want string
	}{
		"no signature published":     {"", "SHA256SUMS.ed25519"},
		"signed by another key":      {sign(otherPriv, sums), "not signed by the update key"},
		"signature of other content": {sign(priv, sums+"x"), "not signed by the update key"},
		"garbage":                    {"%%%", "not signed by the update key"},
		"valid signature":            {sign(priv, sums), "HTTP 404"}, // got past the signature to the archive download
	} {
		_, applied, err := serve(c.sig).check(ctx)
		if err == nil || applied || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: applied=%v err=%v, want error containing %q", name, applied, err, c.want)
		}
	}
	t.Setenv("UPDATE_PUBLIC_KEY", "not-a-key")
	if _, _, err := serve(sign(priv, sums)).check(ctx); err == nil || !strings.Contains(err.Error(), "not a base64 Ed25519") {
		t.Errorf("a malformed key must refuse updates, got %v", err)
	}
}
