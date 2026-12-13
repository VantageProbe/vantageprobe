package main

import (
	"os"
	"os/exec"
	"runtime"
)

// restrictToOwner makes a file readable by its owner only. On Unix the 0600 mode already does that;
// Go ignores mode bits on Windows,
// where the file would otherwise inherit its folder's access list, so the inherited entries are
// removed and only the current user is
// granted access. Best effort: a failure leaves the folder's own (per-user) permissions in place.
func restrictToOwner(path string) {
	if runtime.GOOS != "windows" {
		return
	}
	user := os.Getenv("USERNAME")
	if user == "" {
		return
	}
	if d := os.Getenv("USERDOMAIN"); d != "" {
		user = d + `\` + user
	}
	_ = exec.Command("icacls", path, "/inheritance:r", "/grant:r", user+":(F)").Run()
}
