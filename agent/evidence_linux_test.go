package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// In a container the spool is a volume, and evidence comes from another file system.
func TestEvidenceMovesBetweenFileSystems(t *testing.T) {
	const memory = "/dev/shm"
	from, err := os.MkdirTemp(memory, "agent-test-*")
	if err != nil {
		t.Skip("there is no ", memory)
	}
	defer os.RemoveAll(from)
	to := t.TempDir()
	device := func(dir string) uint64 {
		st, err := os.Stat(dir)
		if err != nil {
			t.Fatal(err)
		}
		return uint64(st.Sys().(*syscall.Stat_t).Dev)
	}
	if device(from) == device(to) {
		t.Skip(memory, " and the temporary files are in one file system")
	}
	src, dst := filepath.Join(from, "evidence.tar.gz"), filepath.Join(to, "1-1.evidence")
	if err := os.WriteFile(src, []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := moveEvidence(src, dst); got != dst {
		t.Fatalf("it could not be moved: %q", got)
	}
	b, err := os.ReadFile(dst)
	st, _ := os.Stat(dst)
	if err != nil || string(b) != "video" || st.Mode().Perm() != 0o600 {
		t.Errorf("it holds %q (%v, %v)", b, st.Mode(), err)
	}
	if fileExists(src) || fileExists(dst+halfExt) {
		t.Error("something is left of the move")
	}

	// When it cannot be kept, it does not stay where it was for good
	if err := os.WriteFile(src, []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := moveEvidence(src, filepath.Join(to, "gone", "1-1.evidence")); got != "" || fileExists(src) {
		t.Errorf("it is said to be at %q, and is still there: %v", got, fileExists(src))
	}
}
