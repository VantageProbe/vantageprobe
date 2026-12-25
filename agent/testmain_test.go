package main

import (
	"os"
	"testing"
)

// The network path is on by default and takes seconds to trace; the tests that run real checks do not want it, and the ones about it ask for it by name.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == jailCommand {
		os.Exit(runJailed(os.Args[2:])) // the test binary stands in for the agent's; without this it would run every test again
	}
	os.Setenv("NETWORK_PATH", "off")
	// The tests that fake mtr and ping must reach the fake, whatever this machine allows. The built-in prober is tested by name.
	os.Setenv("TRACE_ENGINE", "mtr")
	// AGENT_TEST_JAILED is a built agent: the real-browser tests then run as they do in production, each in its jail.
	if bin := os.Getenv("AGENT_TEST_JAILED"); bin != "" {
		jailBinary = bin
		isolation.Tests = true
	}
	os.Exit(m.Run())
}
