package main

import (
	"net"
	"net/netip"
	"testing"
	"time"
)

// A real capture on the loopback: a connection to a port nothing listens on is refused, and the SYN and the reset are both caught. Skipped where the raw socket cannot be opened.
func TestCaptureLoopbackRefusal(t *testing.T) {
	lo := netip.MustParseAddr("127.0.0.1")
	c := newCapture([]netip.Addr{lo})
	stop, err := startCapture(c, lo)
	if err != nil {
		t.Skipf("cannot capture here: %v", err)
	}
	// a port that was free a moment ago can be taken by something else on a busy machine before the dial: then the dial
	// connects, nothing is refused, and another free port is tried
	refused := false
	for i := 0; i < 10 && !refused; i++ {
		l, _ := net.Listen("tcp", "127.0.0.1:0")
		addr := l.Addr().String()
		l.Close()
		conn, err := net.DialTimeout("tcp", addr, time.Second)
		if err == nil {
			conn.Close()
			continue
		}
		refused = true
	}
	if !refused {
		t.Skip("every port tried was taken before it could be dialled")
	}
	time.Sleep(200 * time.Millisecond)
	stop()
	s := summarize(c.packets(), []netip.Addr{lo})
	// on the loopback both ends are the watched address, so direction is not told apart; the packets themselves are what is checked
	if s.Packets < 2 || s.ResetsIn+s.ResetsOut == 0 {
		t.Errorf("summary %+v", s)
	}
}
