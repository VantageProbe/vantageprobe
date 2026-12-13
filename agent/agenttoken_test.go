package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAgentTokenFromEnvironmentFileOrNeither(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "token")
	os.WriteFile(f, []byte("syn_fromfile\nsecond line is ignored\n"), 0o600)
	for _, c := range []struct {
		name string
		env  map[string]string
		want string
	}{
		{"the variable", map[string]string{"AGENT_TOKEN": "syn_env"}, "syn_env"},
		{"the variable, trimmed", map[string]string{"AGENT_TOKEN": "  syn_env \n"}, "syn_env"},
		{"the file", map[string]string{"AGENT_TOKEN_FILE": f}, "syn_fromfile"},
		{"the variable wins over the file", map[string]string{"AGENT_TOKEN": "syn_env", "AGENT_TOKEN_FILE": f}, "syn_env"},
		{"an empty variable falls back to the file", map[string]string{"AGENT_TOKEN": " ", "AGENT_TOKEN_FILE": f}, "syn_fromfile"},
		{"neither", map[string]string{}, ""},
	} {
		got, err := agentToken(envOf(c.env), 0)
		if err != nil || got != c.want {
			t.Errorf("%s: %q, %v; want %q", c.name, got, err, c.want)
		}
	}
}

func TestAgentTokenWaitsForTheFileThenGivesUp(t *testing.T) {
	f := filepath.Join(t.TempDir(), "late")
	go func() {
		time.Sleep(1500 * time.Millisecond)
		os.WriteFile(f, []byte("syn_late\n"), 0o600)
	}()
	start := time.Now()
	got, err := agentToken(envOf(map[string]string{"AGENT_TOKEN_FILE": f}), 10*time.Second)
	if err != nil || got != "syn_late" {
		t.Fatalf("%q %v", got, err)
	}
	if d := time.Since(start); d < time.Second || d > 5*time.Second {
		t.Errorf("waited %v for a file that appeared after 1.5 s", d)
	}
	if _, err := agentToken(envOf(map[string]string{"AGENT_TOKEN_FILE": filepath.Join(t.TempDir(), "never")}), 0); err == nil {
		t.Error("a file that never appears is an error, not an empty token")
	}
	empty := filepath.Join(t.TempDir(), "empty")
	os.WriteFile(empty, []byte("\n"), 0o600)
	if _, err := agentToken(envOf(map[string]string{"AGENT_TOKEN_FILE": empty}), 0); err == nil {
		t.Error("an empty file is an error")
	}
}

func TestTheTokenFileIsNotPassedOnToTests(t *testing.T) {
	out := withoutCredentials([]string{"PATH=/bin", "AGENT_TOKEN=x", "AGENT_TOKEN_FILE=/run/token", "agent_token_file=/y", "KEEP=1"})
	for _, kv := range out {
		if kv != "PATH=/bin" && kv != "KEEP=1" {
			t.Errorf("%q was passed on", kv)
		}
	}
}
