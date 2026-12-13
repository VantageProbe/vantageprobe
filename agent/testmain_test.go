package main

import (
	"os"
	"testing"
)

// The network path is on by default and takes seconds to trace; the tests that run real checks do not want it, and the ones about it ask for it by name.
func TestMain(m *testing.M) {
	os.Setenv("NETWORK_PATH", "off")
	// The tests that fake mtr and ping must reach the fake, whatever this machine allows. The built-in prober is tested by name.
	os.Setenv("TRACE_ENGINE", "mtr")
	os.Exit(m.Run())
}
