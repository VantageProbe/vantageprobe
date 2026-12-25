//go:build !linux

package main

func jailProbe() (bool, string) {
	return false, "this system has no Landlock; run browser tests on a Linux agent to keep them apart"
}

func hideProcess() {}

func runJailed([]string) int { return 126 }
