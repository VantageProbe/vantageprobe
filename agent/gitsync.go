package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Keeping Playwright tests in git means one commit updates every agent: each agent pulls
// TESTS_GIT_URL on a
// timer. A run in progress is never disturbed: syncing takes the write lock, browser runs hold the
// read lock.

func git(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = subprocessEnv("GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	s := strings.TrimSpace(string(out))
	if err != nil {
		return s, fmt.Errorf("git %s: %s", args[0], firstLine(s, err))
	}
	return s, nil
}

func fileHash(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

// syncTests clones or fast-forwards dir to the branch tip. It returns the short commit now checked
// out
// and whether the working tree changed. When package-lock.json changed it runs `npm ci`.
func syncTests(ctx context.Context, dir, url, branch string) (commit string, changed bool, err error) {
	if branch == "" {
		branch = "main"
	}
	lockBefore := fileHash(filepath.Join(dir, "package-lock.json"))
	if _, statErr := os.Stat(filepath.Join(dir, ".git")); statErr != nil {
		if entries, _ := os.ReadDir(dir); len(entries) > 0 {
			return "", false, fmt.Errorf("%s exists and is not a git checkout; empty it or unset TESTS_GIT_URL", dir)
		}
		if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
			return "", false, err
		}
		if _, err := git(ctx, "", "clone", "--depth", "1", "--branch", branch, url, dir); err != nil {
			return "", false, err
		}
		changed = true
	} else {
		before, _ := git(ctx, dir, "rev-parse", "HEAD")
		if _, err := git(ctx, dir, "fetch", "--depth", "1", url, branch); err != nil {
			return "", false, err
		}
		if _, err := git(ctx, dir, "reset", "--hard", "FETCH_HEAD"); err != nil {
			return "", false, err
		}
		after, _ := git(ctx, dir, "rev-parse", "HEAD")
		changed = before != after
	}
	commit, _ = git(ctx, dir, "rev-parse", "--short", "HEAD")
	_, nmErr := os.Stat(filepath.Join(dir, "node_modules"))
	if _, pkgErr := os.Stat(filepath.Join(dir, "package.json")); pkgErr == nil &&
		(nmErr != nil || fileHash(filepath.Join(dir, "package-lock.json")) != lockBefore) {
		npm := exec.CommandContext(ctx, getenv("NPM_BIN", "npm"), "ci", "--no-audit", "--no-fund")
		npm.Dir = dir
		npm.Env = subprocessEnv()
		if out, e := npm.CombinedOutput(); e != nil {
			return commit, changed, fmt.Errorf("npm ci failed: %s", firstLine(string(out), e))
		}
		changed = true
	}
	return commit, changed, nil
}

func testsSyncMode(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "off":
		return "off"
	default:
		return "controlplane"
	}
}

func (a *Agent) gitSyncLoop(ctx context.Context) {
	url := os.Getenv("TESTS_GIT_URL")
	if url == "" {
		// The default: a new agent takes the tests deployed in the interface. Only "off" (or a git
		// URL) changes that, so the command the Agents page shows needs no extra setting.
		if testsSyncMode(os.Getenv("TESTS_SYNC")) == "controlplane" {
			a.cpSyncLoop(ctx)
		}
		return
	}
	branch := getenv("TESTS_GIT_BRANCH", "main")
	every := time.Duration(envInt("TESTS_GIT_INTERVAL", 300)) * time.Second
	var waiters []chan struct{}
	for {
		sctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
		a.testsMu.Lock()
		commit, changed, err := syncTests(sctx, a.testsDir, url, branch)
		a.testsMu.Unlock()
		cancel()
		if err != nil {
			log.Printf("tests sync: %v", err)
		} else if changed {
			log.Printf("tests sync: now at %s", commit)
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
