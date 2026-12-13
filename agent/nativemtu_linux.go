//go:build linux

package main

import (
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"net"
	"time"

	"golang.org/x/sys/unix"
)

// nativeMTUProbe sends echo requests with the don't-fragment bit set on a raw socket, instead of starting a ping for each size.
//
// The socket is not connected: a connected raw socket only hears from the target, and "fragmentation needed" comes from a router on the
// way. When the kernel already knows a smaller limit for the destination (learned from an earlier message, and kept for minutes) the send
// itself fails with EMSGSIZE; that limit is then read back from a connected UDP socket.
func nativeMTUProbe(dst net.IP, perProbe time.Duration) (probe func(size int) mtuProbe, closeFn func(), err error) {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, unix.IPPROTO_ICMP)
	if err != nil {
		return nil, nil, err
	}
	if err := unix.SetsockoptInt(fd, unix.IPPROTO_IP, unix.IP_MTU_DISCOVER, unix.IP_PMTUDISC_DO); err != nil {
		closeFD(fd)
		return nil, nil, err
	}
	var to [4]byte
	copy(to[:], dst.To4())
	sa := &unix.SockaddrInet4{Addr: to}
	id := uint16(rand.UintN(65535)) + 1
	var seq uint16
	pkt, buf := make([]byte, 2048), make([]byte, 2048)
	kernelMTU := func() int {
		u, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
		if err != nil {
			return 0
		}
		defer closeFD(u)
		if unix.Connect(u, &unix.SockaddrInet4{Addr: to, Port: 9}) != nil {
			return 0
		}
		m, _ := unix.GetsockoptInt(u, unix.IPPROTO_IP, unix.IP_MTU)
		return m
	}
	probe = func(size int) mtuProbe {
		seq++
		p := echoRequest(pkt, id, seq, size-icmpIPv4)
		if err := unix.Sendto(fd, p, 0, sa); err != nil {
			if errors.Is(err, unix.EMSGSIZE) {
				return mtuProbe{Frag: true, MTU: kernelMTU()}
			}
			return mtuProbe{Err: err}
		}
		deadline := time.Now().Add(perProbe)
		for {
			left := time.Until(deadline)
			if left <= 0 {
				return mtuProbe{}
			}
			pfd := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
			if n, _ := unix.Poll(pfd, int(left.Milliseconds())+1); n <= 0 {
				continue
			}
			for {
				n, _, _, _, err := unix.Recvmsg(fd, buf, nil, unix.MSG_DONTWAIT)
				if err != nil {
					break
				}
				if r, ok := mtuAnswer(buf[:n], id, seq); ok {
					return r
				}
			}
		}
	}
	return probe, func() { closeFD(fd) }, nil
}

// mtuAnswer reads an IPv4 packet and says what it means for the probe with this id and sequence number.
func mtuAnswer(b []byte, id, seq uint16) (mtuProbe, bool) {
	if len(b) < 28 || b[0]>>4 != 4 || b[9] != 1 {
		return mtuProbe{}, false
	}
	m := b[int(b[0]&0xf)*4:]
	if len(m) < 8 {
		return mtuProbe{}, false
	}
	switch m[0] {
	case 0:
		if binary.BigEndian.Uint16(m[4:]) == id && binary.BigEndian.Uint16(m[6:]) == seq {
			return mtuProbe{OK: true}, true
		}
	case 3:
		if m[1] != 4 || len(m) < 8+28 {
			return mtuProbe{}, false
		}
		in := m[8:]
		q := in[int(in[0]&0xf)*4:]
		if in[9] == 1 && len(q) >= 8 && q[0] == 8 && binary.BigEndian.Uint16(q[4:]) == id && binary.BigEndian.Uint16(q[6:]) == seq {
			return mtuProbe{Frag: true, MTU: int(binary.BigEndian.Uint16(m[6:]))}, true
		}
	}
	return mtuProbe{}, false
}
