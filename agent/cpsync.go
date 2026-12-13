package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Tests deployed from the control plane UI: poll /api/v1/agent/tests (the commit id is the ETag)
// and
// unpack the tarball over the tests folder. node_modules is kept; npm ci runs when the lockfile
// changes.
// Used when TESTS_GIT_URL is not set, so a single control plane is all you need.

func (a *Agent) cpSyncOnce(ctx context.Context, etagFile string) (changed bool, err error) {
	req, err := http.NewRequestWithContext(ctx, "GET", a.controlURL+"/api/v1/agent/tests", nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	if b, e := os.ReadFile(etagFile); e == nil {
		// Skip the 304 shortcut only when dependencies still need installing (package.json but no
		// node_modules).
		_, pkgErr := os.Stat(filepath.Join(a.testsDir, "package.json"))
		_, nmErr := os.Stat(filepath.Join(a.testsDir, "node_modules"))
		if pkgErr != nil || nmErr == nil {
			req.Header.Set("If-None-Match", strings.TrimSpace(string(b)))
		}
	}
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified {
		return false, nil
	}
	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("control plane answered %d", resp.StatusCode)
	}
	lockBefore := fileHash(filepath.Join(a.testsDir, "package-lock.json"))
	if err := os.MkdirAll(a.testsDir, 0o755); err != nil {
		return false, err
	}
	stage, err := os.MkdirTemp(filepath.Dir(a.testsDir), ".tests-stage-")
	if err != nil {
		return false, err
	}
	defer os.RemoveAll(stage)
	if err := untarGz(resp.Body, stage); err != nil {
		return false, err
	}
	// Remove what the previous deploy put here (everything but node_modules), then move the new
	// files in.
	old, _ := os.ReadDir(a.testsDir)
	for _, e := range old {
		if e.Name() == "node_modules" || e.Name() == "test-results" || e.Name() == "playwright-report" {
			continue
		}
		os.RemoveAll(filepath.Join(a.testsDir, e.Name()))
	}
	fresh, _ := os.ReadDir(stage)
	for _, e := range fresh {
		if err := os.Rename(filepath.Join(stage, e.Name()), filepath.Join(a.testsDir, e.Name())); err != nil {
			return false, err
		}
	}
	_, nmErr := os.Stat(filepath.Join(a.testsDir, "node_modules"))
	if _, pkgErr := os.Stat(filepath.Join(a.testsDir, "package.json")); pkgErr == nil &&
		(nmErr != nil || fileHash(filepath.Join(a.testsDir, "package-lock.json")) != lockBefore) {
		npm := exec.CommandContext(ctx, getenv("NPM_BIN", "npm"), "ci", "--no-audit", "--no-fund")
		npm.Dir = a.testsDir
		npm.Env = subprocessEnv()
		if out, e := npm.CombinedOutput(); e != nil {
			return true, fmt.Errorf("npm ci failed: %s", firstLine(string(out), e))
		}
	}
	if et := resp.Header.Get("ETag"); et != "" {
		_ = os.WriteFile(etagFile, []byte(et), 0o644)
	}
	return true, nil
}

func untarGz(r io.Reader, dir string) error {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	root := filepath.Clean(dir) + string(os.PathSeparator)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		target := filepath.Join(dir, filepath.FromSlash(h.Name))
		if !strings.HasPrefix(target+string(os.PathSeparator), root) {
			return fmt.Errorf("unsafe path in tests archive: %s", h.Name)
		}
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if err != nil {
				return err
			}
			if _, err := io.Copy(f, io.LimitReader(tr, 64<<20)); err != nil {
				f.Close()
				return err
			}
			f.Close()
		}
	}
}

func (a *Agent) cpSyncLoop(ctx context.Context) {
	if os.Getenv("TESTS_SYNC") == "off" {
		return
	}
	// The ETag lives inside the tests folder, not the spool: a recreated container starts from the
	// specs baked
	// into the image while the spool volume survives, and an ETag kept there would make the control
	// plane answer
	// 304 and leave every spec deployed from the UI missing until the next deploy.
	etagFile := filepath.Join(a.testsDir, ".vantageprobe-etag")
	every := time.Duration(envInt("TESTS_SYNC_INTERVAL", 60)) * time.Second
	var waiters []chan struct{}
	for {
		sctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
		a.testsMu.Lock()
		changed, err := a.cpSyncOnce(sctx, etagFile)
		a.testsMu.Unlock()
		cancel()
		if err != nil {
			log.Printf("tests sync: %v", err)
		} else if changed {
			log.Printf("tests sync: updated from control plane")
		}
		for _, w := range waiters {
			close(w)
		}
		waiters = nil
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		case w := <-a.syncKick:
			waiters = append(waiters, w)
		}
	}
}
