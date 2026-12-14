//go:build windows

package main

import "os/exec"

// Browser checks run on Linux agents; on Windows there is no process group to signal, so stopping is killing.
func ownGroup(cmd *exec.Cmd) {}

func interruptGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func killGroup(cmd *exec.Cmd) { interruptGroup(cmd) }
