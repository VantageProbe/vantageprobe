package main

import (
	"log"
	"os"
	"os/user"
	"runtime"
	"strconv"
	"strings"
)

// isolation is how this agent is kept apart from the pages its browser opens: which user it runs as, whether it
// holds NET_RAW, and whether Chromium's own sandbox is on. It is set once at start and reported in every heartbeat.
type isolationState struct {
	User        string `json:"user"`
	Root        bool   `json:"root"`
	NetRaw      bool   `json:"net_raw"`
	Sandbox     bool   `json:"browser_sandbox"`
	SandboxNote string `json:"sandbox_note,omitempty"`
	Tests       bool   `json:"test_isolation"` // each browser test is kept from the others and from the agent (see testjail.go)
	TestsNote   string `json:"test_isolation_note,omitempty"`

	testsRequired bool // TEST_ISOLATION=on: browser tests do not run without it
}

var isolation isolationState

// setupIsolation decides whether browsers run with Chromium's sandbox. BROWSER_SANDBOX is auto (the default: on
// where it works, and the agent says why where it does not), on, or off. The decision reaches the browser runs and
// the recorder through MONITOR_CHROMIUM_SANDBOX.
func setupIsolation(getenv func(string, string) string, netRaw bool) {
	isolation = isolationState{User: currentUser(), Root: os.Geteuid() == 0, NetRaw: netRaw}
	if runtime.GOOS != "linux" {
		return // Playwright's own default applies on macOS and Windows
	}
	setupTestIsolation(getenv)
	switch strings.ToLower(strings.TrimSpace(getenv("BROWSER_SANDBOX", "auto"))) {
	case "off", "false", "0", "no":
		isolation.SandboxNote = "turned off with BROWSER_SANDBOX=off"
	case "on", "true", "1", "yes":
		isolation.Sandbox = true
	default:
		isolation.Sandbox, isolation.SandboxNote = sandboxProbe()
	}
	if isolation.Sandbox {
		os.Setenv("MONITOR_CHROMIUM_SANDBOX", "1")
		log.Printf("browser sandbox: on (runs as %s)", isolation.User)
	} else {
		os.Setenv("MONITOR_CHROMIUM_SANDBOX", "0")
		log.Printf("browser sandbox: OFF, %s; a page that breaks out of the browser reaches the agent itself. See docs/security.md", isolation.SandboxNote)
	}
}

// setupTestIsolation decides whether each browser test runs in a jail of its own. TEST_ISOLATION is auto (the default: on where the kernel can,
// and the agent says why where it cannot), on (browser tests are refused without it) or off.
func setupTestIsolation(getenv func(string, string) string) {
	mode := strings.ToLower(strings.TrimSpace(getenv("TEST_ISOLATION", "auto")))
	switch mode {
	case "off", "false", "0", "no":
		isolation.TestsNote = "turned off with TEST_ISOLATION=off"
	default:
		isolation.Tests, isolation.TestsNote = jailProbe()
		isolation.testsRequired = mode == "on" || mode == "true" || mode == "1" || mode == "yes"
	}
	switch {
	case isolation.Tests:
		log.Print("test isolation: on (a browser test cannot change other tests or read the agent's files)")
	case isolation.testsRequired:
		log.Printf("test isolation: not possible, %s; browser tests are refused (TEST_ISOLATION=on)", isolation.TestsNote)
	default:
		log.Printf("test isolation: OFF, %s; a browser test can change the tests that run after it and read the agent's token. See docs/security.md", isolation.TestsNote)
	}
}

func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return "uid " + strconv.Itoa(os.Geteuid())
}

// report is what the heartbeat carries.
func (s isolationState) report() map[string]any {
	if runtime.GOOS != "linux" {
		return map[string]any{"user": s.User, "root": s.Root}
	}
	m := map[string]any{"user": s.User, "root": s.Root, "net_raw": s.NetRaw, "browser_sandbox": s.Sandbox, "test_isolation": s.Tests}
	if s.SandboxNote != "" {
		m["sandbox_note"] = s.SandboxNote
	}
	if s.TestsNote != "" {
		m["test_isolation_note"] = s.TestsNote
	}
	return m
}
