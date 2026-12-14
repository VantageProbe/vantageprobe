//go:build !linux

package main

// On macOS and Windows the agent runs as an installed program, not in the container image, and Chromium uses
// the sandbox those systems give it.

func raiseNetRaw() bool { return false }

func sandboxProbe() (bool, string) { return true, "" }
