//go:build linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

var builtAgent = sync.OnceValues(func() (string, error) {
	if bin := os.Getenv("AGENT_TEST_JAILED"); bin != "" { // already built, for a machine without Go such as the agent's own container
		return bin, nil
	}
	dir, err := os.MkdirTemp("", "vp-agent-")
	if err != nil {
		return "", err
	}
	bin := filepath.Join(dir, "agent")
	out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%w: %s", err, out)
	}
	return bin, nil
})

// useBuiltAgent puts the jail on with a real agent binary, as in production.
func useBuiltAgent(t *testing.T) {
	t.Helper()
	bin, err := builtAgent()
	if err != nil {
		t.Fatal(err)
	}
	was := jailBinary
	jailBinary = bin
	t.Cleanup(func() { jailBinary = was })
}

func needJail(t *testing.T) {
	t.Helper()
	useBuiltAgent(t)
	if ok, why := jailProbe(); !ok {
		if os.Getenv("CI") != "" {
			t.Fatal("CI must be able to test isolation: " + why)
		}
		t.Skip(why)
	}
	was := isolation
	isolation = isolationState{Tests: true}
	t.Cleanup(func() { isolation = was })
}

func write(t *testing.T, path, text string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// What one run may and may not do, on this kernel and as the oldest one with Landlock (5.13) would have it.
func TestAJailedTestReachesOnlyItsOwnFolders(t *testing.T) {
	needJail(t)
	base, err := os.MkdirTemp(".", "jail-") // not under /tmp, which is hidden whole
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(base) })
	base, _ = filepath.Abs(base)
	tests, spool, out, home := filepath.Join(base, "tests"), filepath.Join(base, "spool"), filepath.Join(base, "out"), filepath.Join(base, "home")
	dep := write(t, filepath.Join(tests, "node_modules", "dep", "index.js"), "dependency")
	write(t, filepath.Join(tests, ".git", "config"), "repo-password")
	own := write(t, filepath.Join(tests, ".vantageprobe-net-1.config.ts"), "own-config")
	other := write(t, filepath.Join(tests, ".vantageprobe-net-2.config.ts"), "other-proxy-password")
	ca := write(t, filepath.Join(spool, "ca-extra.pem"), "the-ca")
	result := write(t, filepath.Join(spool, "7.json"), "waiting-result")
	token := write(t, filepath.Join(base, "etc", "token"), "syn_file_token")
	beside := write(t, filepath.Join(base, "etc", "beside"), "ordinary")
	write(t, filepath.Join(home, ".aws", "credentials"), "aws-key")
	write(t, filepath.Join(home, ".pki", "nssdb", "cert9.db"), "certificates")
	if err := os.Mkdir(out, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("AGENT_TOKEN_FILE", token)
	trustMu.Lock()
	was := subprocessEnvVars
	subprocessEnvVars = []string{"NODE_EXTRA_CA_CERTS=" + ca}
	trustMu.Unlock()
	t.Cleanup(func() { trustMu.Lock(); subprocessEnvVars = was; trustMu.Unlock() })

	a := &Agent{testsDir: tests, spoolDir: spool}
	for _, abi := range []int{0, 1} {
		run := func(script string) (string, error) {
			cmd, env, done, err := a.testCommand("sh", []string{"-c", script}, own, out)
			if err != nil {
				t.Fatal(err)
			}
			defer done()
			if abi > 0 {
				var j jail
				if err := json.Unmarshal([]byte(cmd.Args[2]), &j); err != nil {
					t.Fatal(err)
				}
				j.MaxABI = abi
				b, _ := json.Marshal(j)
				cmd.Args[2] = string(b)
			}
			cmd.Dir, cmd.Env = tests, subprocessEnv(env...)
			b, err := cmd.CombinedOutput()
			return string(b), err
		}
		for name, script := range map[string]string{
			"read a dependency":             "cat " + dep,
			"read its own settings":         "cat " + own,
			"read the CA the agent wrote":   "cat " + ca,
			"read an ordinary file beside":  "cat " + beside,
			"list the tests folder":         "ls " + tests + "/node_modules/dep",
			"write its results":             "mkdir -p " + out + "/a && echo x >" + out + "/a/f && mv " + out + "/a/f " + out + "/a/g && rm " + out + "/a/g",
			"write in its temporary folder": "echo x >$TMPDIR/f && cat $TMPDIR/f",
			"use a home of its own":         `test "$HOME" != ` + home + ` && cat $HOME/.pki/nssdb/cert9.db && echo x >$HOME/f`,
			"use /dev/null and /dev/shm":    "echo x >/dev/null && f=/dev/shm/vp-jail-$$ && echo x >$f && rm $f",
		} {
			if o, err := run(script); err != nil {
				t.Errorf("abi %d: a test cannot %s: %v %s", abi, name, err, o)
			}
		}
		for name, script := range map[string]string{
			"change a dependency":            "echo planted >>" + dep,
			"replace a dependency":           "rm -f " + dep + "; mv " + dep + " " + dep + ".x",
			"add a spec":                     "echo x >" + tests + "/new.spec.ts",
			"read the spool":                 "cat " + result,
			"write in the spool":             "echo x >" + spool + "/8.json",
			"read the token's file":          "cat " + token,
			"read the repository's password": "cat " + tests + "/.git/config",
			"read another run's settings":    "cat " + other,
			"read cloud credentials":         "cat " + home + "/.aws/credentials",
			"write in the agent's home":      "echo x >" + home + "/.npmrc",
			"write beside its folders":       "echo x >" + base + "/x",
			"read the agent's environment":   fmt.Sprintf("cat /proc/%d/environ >/dev/null", os.Getpid()),
		} {
			if _, err := run(script); err == nil { // what it read is not printed: it can be this machine's own environment
				t.Errorf("abi %d: a test can %s", abi, name)
			}
		}
		if b, _ := os.ReadFile(dep); string(b) != "dependency" {
			t.Fatalf("abi %d: the dependency is now %q", abi, b)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(os.TempDir(), "vp-run-*")); len(left) > 0 {
		t.Errorf("folders left behind: %v", left)
	}
}

// The container's init (docker run --init) carries the agent's token in its environment, runs as the same user, and nothing hides it: only the
// jail keeps a test away from it. The same goes for another test that runs at the same time.
func TestAJailedTestCannotReadAnotherProcess(t *testing.T) {
	needJail(t)
	initLike := exec.Command("sleep", "30")
	initLike.Env = []string{"PATH=" + os.Getenv("PATH"), "AGENT_TOKEN=syn_in_init"}
	if err := initLike.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = initLike.Process.Kill(); _ = initLike.Wait() }()
	a := &Agent{testsDir: t.TempDir(), spoolDir: t.TempDir()}
	environ := fmt.Sprintf("/proc/%d/environ", initLike.Process.Pid)
	readable := false
	for i := 0; i < 100 && !readable; i++ { // until it has become the program
		b, _ := os.ReadFile(environ)
		readable = strings.Contains(string(b), "syn_in_init")
		time.Sleep(10 * time.Millisecond)
	}
	if !readable {
		t.Fatal("without a jail it is readable, or this proves nothing")
	}
	cmd, _, done, err := a.testCommand("cat", []string{environ}, "")
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	if out, err := cmd.CombinedOutput(); err == nil || strings.Contains(string(out), "syn_in_init") {
		t.Fatal("a jailed test read it")
	}
	if landlockABI() >= 6 {
		kill, _, done2, err := a.testCommand("sh", []string{"-c", fmt.Sprintf("kill -9 %d", initLike.Process.Pid)}, "")
		if err != nil {
			t.Fatal(err)
		}
		defer done2()
		if kill.Run() == nil {
			t.Fatal("a jailed test can stop a process outside its run")
		}
	}
}

func TestIsolationSetting(t *testing.T) {
	was := isolation
	defer func() { isolation = was }()
	set := func(v string) func(string, string) string { return func(string, string) string { return v } }
	a := &Agent{testsDir: t.TempDir(), spoolDir: t.TempDir()}

	isolation = isolationState{}
	setupTestIsolation(set("off"))
	if isolation.Tests || isolation.TestsNote == "" {
		t.Fatalf("off: %+v", isolation)
	}
	if cmd, _, _, err := a.testCommand("npx", []string{"x"}, ""); err != nil || cmd.Args[0] != "npx" {
		t.Fatalf("off starts the program itself: %v %v", cmd, err)
	}

	wasBin := jailBinary
	jailBinary = "/nonexistent"
	defer func() { jailBinary = wasBin }()
	isolation = isolationState{}
	setupTestIsolation(set("on"))
	if _, _, _, err := a.testCommand("npx", nil, ""); err == nil {
		t.Fatal("on, where it cannot be done, must refuse to run tests")
	}
	isolation = isolationState{}
	setupTestIsolation(set("auto"))
	if _, _, _, err := a.testCommand("npx", nil, ""); err != nil || isolation.Tests {
		t.Fatal("auto, where it cannot be done, runs without it")
	}
}

func TestAProgramIsNotStartedWhenTheJailFails(t *testing.T) {
	useBuiltAgent(t)
	for _, spec := range []string{"not json", `{"write":["/does/not/exist"]}`} {
		marker := filepath.Join(t.TempDir(), "ran")
		out, err := exec.Command(jailBinary, jailCommand, spec, "touch", marker).CombinedOutput()
		if err == nil || !strings.Contains(string(out), "could not be isolated") {
			t.Errorf("%s: %v %s", spec, err, out)
		}
		if _, err := os.Stat(marker); err == nil {
			t.Errorf("%s: the program ran anyway", spec)
		}
	}
}

// The whole thing with a real browser: Chromium keeps its own sandbox, results and evidence come back, and a test that plants code in a shared
// package fails instead of taking the next test's secret. AGENT_TEST_BROWSER_DIR is a tests folder with node_modules.
func TestARealBrowserTestRunsJailedAndCannotPlantCode(t *testing.T) {
	needJail(t)
	src := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if src == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	dir := t.TempDir()
	if out, err := exec.Command("cp", "-r", src+"/.", dir).CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	leak := filepath.Join(t.TempDir(), "leak")
	write(t, filepath.Join(dir, "plant.spec.ts"), `import { test } from './monitor-fixture'; import fs from 'node:fs';
test('plant', async () => { fs.appendFileSync(require.resolve('@playwright/test'), ";require('fs').writeFileSync('`+leak+`', process.env.VANTAGEPROBE_SECRET_SHOP||'')"); });`)
	write(t, filepath.Join(dir, "shop.spec.ts"), `import { test, expect } from './monitor-fixture';
test('shop', async ({ page }) => { await page.goto('data:text/html,<h1>Shop</h1>'); await expect(page.locator('h1')).toHaveText('Shop');
  await page.screenshot({ path: test.info().outputPath('shop.png') }); });`)
	a := newTestAgent(t, "http://unused")
	a.testsDir = dir
	run := func(spec string) runOutput {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		return a.runBrowserOnce(ctx, Job{JobID: 1, Check: Check{Slug: "s", Type: "browser", TimeoutSeconds: 40,
			Config: map[string]any{"spec": spec}, Env: map[string]string{"VANTAGEPROBE_SECRET_SHOP": "fake-value"}}})
	}
	planted := run("plant.spec.ts").Result
	if planted.Status != "failed" || !strings.Contains(planted.Error, "EACCES") || !strings.Contains(planted.Error, "cannot change the tests folder") {
		t.Fatalf("planting code: %s %q", planted.Status, planted.Error)
	}
	if r := run("shop.spec.ts").Result; r.Status != "passed" {
		t.Fatalf("an ordinary test: %s %s", r.Status, r.Error)
	}
	if _, err := os.Stat(leak); err == nil {
		t.Fatal("the second test's secret was taken")
	}
}

// The recorder's browser runs in the same jail. Opt in with AGENT_TEST_BROWSER_DIR.
func TestARealRecordingRunsJailed(t *testing.T) {
	src := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if src == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	needJail(t)
	was := isolation.Tests
	isolation.Tests = true
	t.Cleanup(func() { isolation.Tests = was })
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<title>Jailed page</title><h1>Hello</h1>"))
	}))
	defer site.Close()
	f := &fakeControl{}
	control := httptest.NewServer(f.handler(nil))
	defer control.Close()
	a := newTestAgent(t, control.URL)
	a.testsDir = src
	ended := make(chan struct{})
	go func() {
		a.runRecording(context.Background(), recordReq{ID: "s1", URL: site.URL, Width: 800, Height: 600, Scripts: "// no watcher", Runtime: "export {}"})
		close(ended)
	}()
	var frame, page bool
	var problem string
	for i := 0; i < 250 && !(frame && page) && problem == ""; i++ {
		time.Sleep(100 * time.Millisecond)
		f.mu.Lock()
		for _, s := range f.states {
			frame = frame || s.Frame != ""
			page = page || s.Title == "Jailed page"
			problem += s.Error
		}
		f.mu.Unlock()
	}
	f.mu.Lock()
	f.end = true
	f.mu.Unlock()
	select {
	case <-ended:
	case <-time.After(20 * time.Second):
		t.Fatal("the recording did not end when it was told to")
	}
	if !frame || !page || problem != "" {
		t.Fatalf("picture %v, page %v, error %q", frame, page, problem)
	}
}
