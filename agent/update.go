package main

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Self-update for the endpoint agent (opt-in with AUTO_UPDATE=true; the installers turn it on).
// Every few hours it reads LATEST from the
// release location, and when that is newer it downloads this platform's archive, checks it against
// SHA256SUMS, extracts the binary,
// runs it with --version to prove it works and reports the expected version, and only then swaps it
// in. The old binary is kept as
// <name>.old until the next start. After a swap the agent exits and its service supervisor
// (systemd, launchd, the Windows task) starts
// the new one. Any failure leaves the running binary exactly as it was.
//
//	UPDATE_BASE           where LATEST, SHA256SUMS and the archives are (default: the latest GitHub release); point it at your own mirror
//	UPDATE_PUBLIC_KEY     base64 Ed25519 key that must have signed SHA256SUMS (SHA256SUMS.ed25519); builds from a release carry theirs
//	UPDATE_INTERVAL_HOURS how often to look (default 6)
const defaultUpdateBase = "https://github.com/VantageProbe/vantageprobe/releases/latest/download"

// updateKey is the release signing public key (base64 Ed25519), set at build time with
// -X main.updateKey=... or at run time with UPDATE_PUBLIC_KEY. When there is one, SHA256SUMS must
// come with a valid SHA256SUMS.ed25519 signature: a checksum file alone only proves the download
// matches what the same server says, so whoever controls the mirror controls the update.
var updateKey = ""

// verifySums checks the detached signature (base64) over the checksum file.
func verifySums(key string, sums, sig []byte) error {
	pub, err := base64.StdEncoding.DecodeString(strings.TrimSpace(key))
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return fmt.Errorf("the update signing key is not a base64 Ed25519 public key")
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sig)))
	if err != nil || !ed25519.Verify(ed25519.PublicKey(pub), sums, raw) {
		return fmt.Errorf("SHA256SUMS is not signed by the update key: refusing to install")
	}
	return nil
}

type updater struct {
	base    string
	client  *http.Client
	exe     string
	current string
	goos    string
	goarch  string
}

func newUpdater(client *http.Client) (*updater, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	return &updater{base: strings.TrimRight(getenv("UPDATE_BASE", defaultUpdateBase), "/"), client: client, exe: exe, current: version, goos: runtime.GOOS, goarch: runtime.GOARCH}, nil
}

// versionNewer reports whether a is a later release than b. "1.2.3" style, with an optional leading
// v; a "-dev" or other suffix sorts before the plain release.
func versionNewer(a, b string) bool {
	parse := func(s string) (n [3]int, pre, ok bool) {
		s = strings.TrimPrefix(strings.TrimSpace(s), "v")
		if i := strings.IndexAny(s, "-+"); i >= 0 {
			s, pre = s[:i], true
		}
		parts := strings.SplitN(s, ".", 3)
		if len(parts) != 3 {
			return n, pre, false
		}
		for i, p := range parts {
			v, err := strconv.Atoi(p)
			if err != nil {
				return n, pre, false
			}
			n[i] = v
		}
		return n, pre, true
	}
	x, xp, xok := parse(a)
	y, yp, yok := parse(b)
	if !xok || !yok {
		return false // anything that is not a release number is never "newer"
	}
	for i := range x {
		if x[i] != y[i] {
			return x[i] > y[i]
		}
	}
	return !xp && yp
}

func (u *updater) fetch(ctx context.Context, name string, limit int64) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.base+"/"+name, nil)
	if err != nil {
		return nil, err
	}
	res, err := u.client.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return nil, fmt.Errorf("%s answered HTTP %d", name, res.StatusCode)
	}
	return struct {
		io.Reader
		io.Closer
	}{io.LimitReader(res.Body, limit), res.Body}, nil
}

func (u *updater) assetName() string {
	if u.goos == "windows" {
		return fmt.Sprintf("vantageprobe-agent_%s_%s.zip", u.goos, u.goarch)
	}
	return fmt.Sprintf("vantageprobe-agent_%s_%s.tar.gz", u.goos, u.goarch)
}

// check looks for a newer release and installs it. It returns the new version and true when the
// binary was replaced.
func (u *updater) check(ctx context.Context) (string, bool, error) {
	if strings.Contains(u.current, "-dev") && os.Getenv("UPDATE_FORCE") == "" {
		return "", false, nil // a build from source is never replaced behind its owner's back
	}
	r, err := u.fetch(ctx, "LATEST", 64)
	if err != nil {
		return "", false, fmt.Errorf("reading LATEST: %w", err)
	}
	b, _ := io.ReadAll(r)
	r.Close()
	latest := strings.TrimPrefix(strings.TrimSpace(string(b)), "v")
	if latest == "" || !versionNewer(latest, u.current) {
		return latest, false, nil
	}

	asset := u.assetName()
	sr, err := u.fetch(ctx, "SHA256SUMS", 1<<20)
	if err != nil {
		return "", false, fmt.Errorf("reading SHA256SUMS: %w", err)
	}
	sumsRaw, err := io.ReadAll(sr)
	sr.Close()
	if err != nil {
		return "", false, fmt.Errorf("reading SHA256SUMS: %w", err)
	}
	if key := getenv("UPDATE_PUBLIC_KEY", updateKey); key != "" {
		gr, err := u.fetch(ctx, "SHA256SUMS.ed25519", 4096)
		if err != nil {
			return "", false, fmt.Errorf("reading SHA256SUMS.ed25519: %w", err)
		}
		sig, _ := io.ReadAll(gr)
		gr.Close()
		if err := verifySums(key, sumsRaw, sig); err != nil {
			return "", false, err
		}
	}
	var want string
	sc := bufio.NewScanner(bytes.NewReader(sumsRaw))
	for sc.Scan() {
		if f := strings.Fields(sc.Text()); len(f) == 2 && strings.TrimPrefix(f[1], "*") == asset {
			want = strings.ToLower(f[0])
		}
	}
	if want == "" {
		return "", false, fmt.Errorf("%s is not listed in SHA256SUMS", asset)
	}

	dir := filepath.Dir(u.exe)
	arch, err := os.CreateTemp(dir, ".vantageprobe-update-*")
	if err != nil {
		return "", false, fmt.Errorf("cannot write next to the agent (%s): %w", dir, err)
	}
	defer os.Remove(arch.Name())
	ar, err := u.fetch(ctx, asset, 200<<20)
	if err != nil {
		arch.Close()
		return "", false, err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(arch, h), ar)
	ar.Close()
	arch.Close()
	if err != nil {
		return "", false, err
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != want {
		return "", false, fmt.Errorf("checksum mismatch for %s: refusing to install", asset)
	}

	next := u.exe + ".new"
	if err := extractBinary(arch.Name(), asset, next); err != nil {
		os.Remove(next)
		return "", false, err
	}
	defer os.Remove(next)
	out, err := exec.CommandContext(ctx, next, "--version").CombinedOutput()
	if err != nil || !strings.Contains(string(out), latest) {
		return "", false, fmt.Errorf("the downloaded binary does not run or reports a different version (%q): not installing", strings.TrimSpace(string(out)))
	}
	if err := swapBinary(u.exe, next); err != nil {
		return "", false, err
	}
	return latest, true, nil
}

// extractBinary writes the agent executable found in the archive to dest.
func extractBinary(archive, asset, dest string) error {
	name := "vantageprobe-agent"
	if strings.HasSuffix(asset, ".zip") {
		name += ".exe"
		zr, err := zip.OpenReader(archive)
		if err != nil {
			return err
		}
		defer zr.Close()
		for _, f := range zr.File {
			if f.Name == name {
				rc, err := f.Open()
				if err != nil {
					return err
				}
				defer rc.Close()
				return writeExec(dest, rc)
			}
		}
		return fmt.Errorf("%s has no %s", asset, name)
	}
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	for {
		hd, err := tr.Next()
		if err == io.EOF {
			return fmt.Errorf("%s has no %s", asset, name)
		}
		if err != nil {
			return err
		}
		if filepath.Base(hd.Name) == name && hd.Typeflag == tar.TypeReg {
			return writeExec(dest, tr)
		}
	}
}

func writeExec(dest string, r io.Reader) error {
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, io.LimitReader(r, 300<<20)); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// swapBinary puts next in place of exe, keeping exe as exe.old. A running executable cannot be
// overwritten on Windows but can be
// renamed, so the same two renames work everywhere; if the second fails the first is undone.
func swapBinary(exe, next string) error {
	old := exe + ".old"
	_ = os.Remove(old)
	if err := os.Rename(exe, old); err != nil {
		return fmt.Errorf("cannot move the running agent aside: %w", err)
	}
	if err := os.Rename(next, exe); err != nil {
		_ = os.Rename(old, exe)
		return fmt.Errorf("cannot put the new agent in place (the old one was restored): %w", err)
	}
	return nil
}

// cleanupOldBinary removes what a previous update left behind.
func cleanupOldBinary() {
	if exe, err := os.Executable(); err == nil {
		_ = os.Remove(exe + ".old")
	}
}

func updateEnabled() bool {
	return strings.EqualFold(os.Getenv("AUTO_UPDATE"), "true") || os.Getenv("AUTO_UPDATE") == "1"
}

// updateLoop checks on a schedule and, after installing, calls stop so the agent exits and its
// supervisor restarts it.
func updateLoop(ctx context.Context, client *http.Client, stop func()) {
	u, err := newUpdater(client)
	if err != nil {
		log.Printf("update: disabled: %v", err)
		return
	}
	cleanupOldBinary()
	every := time.Duration(envInt("UPDATE_INTERVAL_SECONDS", envInt("UPDATE_INTERVAL_HOURS", 6)*3600)) * time.Second
	delay := time.Duration(envInt("UPDATE_START_DELAY_SECONDS", 120)) * time.Second
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		cctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
		v, applied, err := u.check(cctx)
		cancel()
		switch {
		case err != nil:
			log.Printf("update: %v", err)
		case applied:
			log.Printf("update: installed %s (was %s); restarting", v, u.current)
			stop()
			return
		}
		delay = every
	}
}
