//go:build !linux

package main

import "net"

// tcpStats needs the kernel's connection counters, which only Linux offers.
func tcpStats(net.Conn) map[string]any { return nil }
