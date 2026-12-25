package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// A browser test is code someone wrote, plus every npm package it uses. All of them run as the agent's own user, so without more a test could
// change the packages and specs the next test loads, read what other runs left behind, or read the agent's token. A jail is what one run may
// touch: its own folders to write, and everything but the agent's own files to read. It is put on by the agent's binary, which starts the
// test (see runJailed), and nothing the test starts can take it off.

// jailCommand is the first argument that makes the agent's binary put a jail on itself and become the program after it.
const jailCommand = "__jailed"

type jail struct {
	Write  []string `json:"write"`         // folders the run may change
	Read   []string `json:"read"`          // readable even when under something hidden
	Tests  string   `json:"tests"`         // the tests folder: readable, except the names in Hide
	Hide   []string `json:"hide"`          // not readable: the spool, the token's file, other runs' folders
	MaxABI int      `json:"abi,omitempty"` // for tests: act as an older kernel would
}

// jailBinary is the program that puts the jail on: this one. A variable so a test can point it at a built agent.
var jailBinary, _ = os.Executable()

var errNoJail = errors.New("this agent may only run browser tests kept apart from each other (TEST_ISOLATION=on), and it cannot do that here")

// testCommand prepares a program that runs a test's code. With isolation it gets a home and a temporary folder of its own, and may write only
// there and in the folders given. The caller calls done when the program has ended.
func (a *Agent) testCommand(name string, args []string, ownConfig string, write ...string) (cmd *exec.Cmd, env []string, done func(), err error) {
	done = func() {}
	if !isolation.Tests {
		if isolation.testsRequired {
			return nil, nil, done, errNoJail
		}
		return exec.Command(name, args...), nil, done, nil
	}
	own, err := os.MkdirTemp("", "vp-run-")
	if err != nil {
		return nil, nil, done, err
	}
	done = func() { os.RemoveAll(own) }
	home, tmp := filepath.Join(own, "home"), filepath.Join(own, "tmp")
	for _, d := range []string{home, tmp} {
		if err := os.Mkdir(d, 0o700); err != nil {
			done()
			return nil, nil, func() {}, err
		}
	}
	realHome, _ := os.UserHomeDir()
	copyNSS(realHome, home) // the certificates the agent trusts, for Chromium
	env = []string{"HOME=" + home, "TMPDIR=" + tmp, "XDG_CACHE_HOME=" + filepath.Join(home, ".cache"), "XDG_CONFIG_HOME=" + filepath.Join(home, ".config"), "XDG_DATA_HOME=" + filepath.Join(home, ".local", "share")}
	if b := browsersDir(realHome); b != "" {
		env = append(env, "PLAYWRIGHT_BROWSERS_PATH="+b)
	}
	tests, err := filepath.Abs(a.testsDir)
	if err != nil {
		done()
		return nil, nil, func() {}, err
	}
	j := jail{Write: append([]string{own}, write...), Tests: tests, Hide: a.hiddenFromTests(realHome, tests, ownConfig), Read: readableForTests(name)}
	spec, err := json.Marshal(j)
	if err != nil {
		done()
		return nil, nil, func() {}, err
	}
	return exec.Command(jailBinary, append([]string{jailCommand, string(spec), name}, args...)...), env, done, nil
}

// hiddenFromTests is what a test has no business reading: results and evidence waiting in the spool, other runs' folders, the settings files of
// runs beside it (they can hold a proxy's password), and the files the agent's own credentials come from.
func (a *Agent) hiddenFromTests(home, tests, ownConfig string) []string {
	hide := []string{os.TempDir(), "/tmp", "/var/tmp", a.spoolDir, getenv("VANTAGEPROBE_SECRETS_DIR", "/run/secrets"), "/run/secrets", filepath.Join(tests, ".git")}
	for _, k := range []string{"AGENT_TOKEN_FILE", "GOOGLE_APPLICATION_CREDENTIALS", "AWS_WEB_IDENTITY_TOKEN_FILE", "AZURE_FEDERATED_TOKEN_FILE", "VAULT_TOKEN_FILE"} {
		if f := strings.TrimSpace(os.Getenv(k)); f != "" {
			hide = append(hide, f)
		}
	}
	if home != "" && home != "/" {
		for _, d := range []string{".aws", ".ssh", ".azure", ".kube", ".docker", ".netrc", ".git-credentials", ".vault-token", filepath.Join(".config", "gcloud")} {
			hide = append(hide, filepath.Join(home, d))
		}
	}
	others, _ := filepath.Glob(filepath.Join(tests, ".vantageprobe-net-*"))
	for _, f := range others {
		if filepath.Base(f) != filepath.Base(ownConfig) {
			hide = append(hide, f)
		}
	}
	out := hide[:0]
	for _, h := range hide {
		if abs, err := filepath.Abs(h); err == nil && h != "" {
			out = append(out, abs)
		}
	}
	return out
}

// readableForTests is what a run needs even where its folder is hidden: the certificate files the agent wrote, the program itself and the browsers.
func readableForTests(program string) []string {
	var out []string
	trustMu.RLock()
	for _, kv := range subprocessEnvVars {
		if _, f, ok := strings.Cut(kv, "="); ok && f != "" {
			out = append(out, f)
		}
	}
	trustMu.RUnlock()
	if p, err := exec.LookPath(program); err == nil {
		if real, err := filepath.EvalSymlinks(p); err == nil {
			out = append(out, real)
		}
	}
	if b := os.Getenv("PLAYWRIGHT_BROWSERS_PATH"); filepath.IsAbs(b) {
		out = append(out, b)
	}
	return out
}

// browsersDir is where Playwright keeps its browsers when that depends on the home folder, which a jailed run does not share.
func browsersDir(home string) string {
	if os.Getenv("PLAYWRIGHT_BROWSERS_PATH") != "" {
		return ""
	}
	cache := os.Getenv("XDG_CACHE_HOME")
	if cache == "" {
		if home == "" {
			return ""
		}
		cache = filepath.Join(home, ".cache")
	}
	return filepath.Join(cache, "ms-playwright")
}

func copyNSS(from, to string) {
	src := filepath.Join(from, ".pki", "nssdb")
	files, err := os.ReadDir(src)
	if from == "" || err != nil {
		return
	}
	dst := filepath.Join(to, ".pki", "nssdb")
	if os.MkdirAll(dst, 0o700) != nil {
		return
	}
	for _, f := range files {
		if b, err := os.ReadFile(filepath.Join(src, f.Name())); err == nil {
			_ = os.WriteFile(filepath.Join(dst, f.Name()), b, 0o600)
		}
	}
}

// jailHint explains a run that failed because it wrote where it may not, which used to work.
func jailHint(message, testsDir string) string {
	if !isolation.Tests || !strings.Contains(message, "EACCES") {
		return ""
	}
	tests, _ := filepath.Abs(testsDir)
	if tests == "" || !strings.Contains(message, tests) {
		return ""
	}
	return " (a test cannot change the tests folder: write to testInfo.outputPath() or os.tmpdir() instead)"
}
