//go:build !windows

package main

// Away from Windows there is nothing to read directly: winNative stays empty and windowsCollectors uses PowerShell, which is what tests
// of the Windows collectors exercise on any machine.
