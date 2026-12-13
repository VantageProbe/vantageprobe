//go:build linux

package main

import (
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// interfaceFor is the network interface traffic to ip leaves by: the one that owns the address the system would send from. Reading one copy of each packet,
// from one interface, keeps a packet that crosses a bridge or a virtual pair from being counted twice (which would look like a retransmission).
func interfaceFor(ip netip.Addr) (idx int, loopback bool, ok bool) {
	c, err := net.Dial("udp", netip.AddrPortFrom(ip, 9).String())
	if err != nil {
		return 0, false, false
	}
	defer c.Close()
	local, _ := netip.AddrFromSlice(c.LocalAddr().(*net.UDPAddr).IP)
	local = local.Unmap()
	ifs, _ := net.Interfaces()
	for _, in := range ifs {
		addrs, _ := in.Addrs()
		for _, a := range addrs {
			if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().Unmap() == local {
				return in.Index, in.Flags&net.FlagLoopback != 0, true
			}
		}
	}
	return 0, false, false
}

// startCapture begins reading packets for c, and returns what ends it. It needs the right to open a packet socket (root, or CAP_NET_RAW, which the agent
// image's container has); without it the error says so and the check runs as it would have.
func startCapture(c *capture, first netip.Addr) (stop func(), err error) {
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, int(htons(unix.ETH_P_ALL)))
	if err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			return nil, errors.New("the agent may not open a packet socket (it needs root or the NET_RAW capability)")
		}
		return nil, err
	}
	idx, loopback, found := interfaceFor(first)
	if found {
		if err := unix.Bind(fd, &unix.SockaddrLinklayer{Protocol: htons(unix.ETH_P_ALL), Ifindex: idx}); err != nil {
			unix.Close(fd)
			return nil, err
		}
	}
	_ = unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &unix.Timeval{Usec: 100_000})
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		buf := make([]byte, 256)
		for {
			select {
			case <-done:
				return
			default:
			}
			n, from, err := unix.Recvfrom(fd, buf, unix.MSG_TRUNC)
			if err != nil {
				continue // a timeout, to look at done again
			}
			ll, ok := from.(*unix.SockaddrLinklayer)
			if !ok || ll.Pkttype == unix.PACKET_LOOPBACK {
				continue
			}
			// on the loopback interface each packet is seen twice (sent, then received): keep the sent one
			if loopback && ll.Pkttype != unix.PACKET_OUTGOING {
				continue
			}
			keep := n
			if keep > len(buf) {
				keep = len(buf)
			}
			src, _, _, _, ok := capIPHeader(buf[:keep])
			if !ok {
				continue
			}
			// what comes from a watched host is inbound, whatever the interface calls it
			c.add(time.Now(), buf[:keep], n, !c.ips[src.Unmap()])
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(done)
			wg.Wait()
			unix.Close(fd)
		})
	}, nil
}
