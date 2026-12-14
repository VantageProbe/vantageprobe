//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

// ownGroup starts the command in a process group of its own, so a signal reaches every process under it (npx, Playwright, its workers).
func ownGroup(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

// interruptGroup asks the whole group to stop as Ctrl-C would: Playwright ends the test, runs its teardown and writes its reports.
func interruptGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGINT)
	}
}

// killGroup stops whatever is left of the group at once.
func killGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}
