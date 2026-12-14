//go:build !linux

package main

import (
	"errors"
	"net"
	"time"
)

func nativeMTUProbe(net.IP, time.Duration) (func(size int) mtuProbe, func(), error) {
	return nil, nil, errors.New("the built-in prober is available on Linux only")
}
