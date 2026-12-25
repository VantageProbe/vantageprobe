//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A spooled result holds what the agent could not yet send, before the control plane has had its say about secrets in it.
func TestSpoolIsPrivateToTheAgentUser(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "spool")
	if err := os.MkdirAll(dir, 0o755); err != nil { // a folder an older version made
		t.Fatal(err)
	}
	t.Setenv("SPOOL_DIR", dir)
	t.Setenv("CONTROL_URL", "http://127.0.0.1:9")
	t.Setenv("AGENT_TOKEN", "tok")
	a, err := newAgent()
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(dir); st.Mode().Perm() != 0o700 {
		t.Errorf("spool folder mode = %o, want 700", st.Mode().Perm())
	}
	art := filepath.Join(t.TempDir(), "evidence.tar.gz")
	if err := os.WriteFile(art, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.out.closed = true // so that it waits for the next time
	a.deliver(t.Context(), Result{JobID: 7}, art)
	files, _ := filepath.Glob(filepath.Join(dir, "*"))
	if len(files) < 2 {
		t.Fatalf("expected a result and an artifact in the spool, got %v", files)
	}
	for _, f := range files {
		if st, _ := os.Stat(f); st.Mode().Perm()&0o077 != 0 {
			t.Errorf("%s mode = %o, readable by others", filepath.Base(f), st.Mode().Perm())
		}
	}
}
