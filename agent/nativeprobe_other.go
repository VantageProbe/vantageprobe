//go:build !linux

package main

import (
	"errors"
	"net"
)

// Off Linux the agent keeps using mtr until the raw-socket behaviour of macOS and Windows has been measured on real machines.

func nativeTransportUnavailable() string { return "the built-in prober is available on Linux only" }

func openTransport(string, net.IP, int, int) (probeTransport, error) {
	return nil, errors.New("the built-in prober is available on Linux only")
}
