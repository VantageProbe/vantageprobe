//go:build !linux

package main

import (
	"errors"
	"net/netip"
)

// Capturing packets uses a Linux packet socket; elsewhere a check with capture_on_failure runs as it would have, and says why nothing was captured.
func startCapture(*capture, netip.Addr) (func(), error) {
	return nil, errors.New("capturing packets is only available on Linux agents")
}
