//go:build linux

package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// The Linux transport: raw sockets and the kernel's own timestamps (SO_TIMESTAMPING). A packet is stamped as it leaves and as it arrives,
// so the round trip does not include the time a thread takes to wake up or a garbage collection pause. When the kernel will not stamp
// (an old kernel, a restricted container) the transport still works and reads the clock after each read, as mtr does.
//
// ICMP probes go out on a raw ICMP socket. UDP and TCP probes are built by hand and sent on a raw IP socket (IP_HDRINCL) so the source port
// stays fixed for the whole trace (one flow, so one path through equal-cost routers) and the probe number rides in the IP identification.
// Answers from routers come back on the raw ICMP socket; a TCP destination answers with SYN-ACK or reset, heard on a raw TCP socket.

var (
	rawProbeOnce   sync.Once
	rawProbeReason string
)

// nativeTransportUnavailable says why raw sockets cannot be used here, or "" when they can. Tried once, for real.
func nativeTransportUnavailable() string {
	rawProbeOnce.Do(func() {
		fd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW, unix.IPPROTO_ICMP)
		if err != nil {
			if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
				rawProbeReason = "raw sockets are not allowed here (needs root or CAP_NET_RAW)"
			} else {
				rawProbeReason = "raw sockets are not available: " + err.Error()
			}
			return
		}
		closeFD(fd)
	})
	return rawProbeReason
}

const (
	rxStampFlags = unix.SOF_TIMESTAMPING_RX_SOFTWARE | unix.SOF_TIMESTAMPING_SOFTWARE
	txStampFlags = unix.SOF_TIMESTAMPING_TX_SOFTWARE | unix.SOF_TIMESTAMPING_SOFTWARE | unix.SOF_TIMESTAMPING_OPT_ID | unix.SOF_TIMESTAMPING_OPT_TSONLY
)

type linuxTransport struct {
	proto      string // icmp | udp | tcp
	dst, src   [4]byte
	dport      uint16
	sport      uint16
	echoID     uint16 // ICMP echo identifier of this flow
	nonce      uint16 // low half of the TCP sequence number
	icmpFD     int    // receives router errors and echo replies; sends ICMP probes
	sendFD     int    // IP_HDRINCL socket for UDP and TCP probes (== icmpFD for ICMP)
	tcpFD      int    // receives SYN-ACK and reset (tcp only), else -1
	holdFD     int    // a bound socket that keeps the source port ours, else -1
	stamped    bool   // kernel send and receive stamps are on
	sendIDs    []uint16
	freshFDs   []int    // held sockets of the extra source ports used for probes to the destination (tcp only)
	freshPorts []uint16 // those ports
	pending    []probeEvent
	buf, oob   []byte
	pollFDs    []unix.PollFd
	sendSA     *unix.SockaddrInet4
	pkt        []byte
	closedOnce sync.Once
}

// openTransport opens the sockets for one flow. localPort 0 picks a free source port (UDP and TCP only; ICMP has no ports).
func openTransport(proto string, dst net.IP, port, localPort int) (probeTransport, error) {
	t := &linuxTransport{proto: proto, icmpFD: -1, sendFD: -1, tcpFD: -1, holdFD: -1, buf: make([]byte, 2048), oob: make([]byte, 256), pkt: make([]byte, 128)}
	copy(t.dst[:], dst.To4())
	t.dport = uint16(port)
	t.echoID, t.nonce = uint16(rand.UintN(65535))+1, uint16(rand.UintN(65535))
	t.sendSA = &unix.SockaddrInet4{Addr: t.dst}
	fail := func(err error) (probeTransport, error) { t.close(); return nil, err }

	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, unix.IPPROTO_ICMP)
	if err != nil {
		return fail(fmt.Errorf("raw ICMP socket: %w", err))
	}
	t.icmpFD = fd
	_ = unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, 1<<20)
	rxOK := unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TIMESTAMPING, rxStampFlags) == nil
	var txOK bool
	switch proto {
	case "icmp":
		t.sendFD = fd
		// one socket both ways: the send flags are a superset of the receive flags, and the receive stamp is the same
		txOK = unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TIMESTAMPING, rxStampFlags|txStampFlags) == nil
		rxOK = txOK
	case "udp", "tcp":
		src, err := sourceFor(dst)
		if err != nil {
			return fail(err)
		}
		t.src = src
		if t.sport, t.holdFD, err = reservePort(proto, localPort); err != nil {
			return fail(err)
		}
		sfd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, unix.IPPROTO_RAW)
		if err != nil {
			return fail(fmt.Errorf("raw IP socket: %w", err))
		}
		t.sendFD = sfd
		txOK = unix.SetsockoptInt(sfd, unix.SOL_SOCKET, unix.SO_TIMESTAMPING, txStampFlags) == nil
		if proto == "tcp" {
			tfd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, unix.IPPROTO_TCP)
			if err != nil {
				return fail(fmt.Errorf("raw TCP socket: %w", err))
			}
			t.tcpFD = tfd
			_ = unix.SetsockoptInt(tfd, unix.SOL_SOCKET, unix.SO_RCVBUF, 1<<20)
			rxOK = rxOK && unix.SetsockoptInt(tfd, unix.SOL_SOCKET, unix.SO_TIMESTAMPING, rxStampFlags) == nil
		}
	default:
		return fail(fmt.Errorf("unsupported protocol %q", proto))
	}
	t.stamped = rxOK && txOK
	t.pollFDs = []unix.PollFd{{Fd: int32(t.icmpFD), Events: unix.POLLIN}}
	if t.sendFD != t.icmpFD {
		t.pollFDs = append(t.pollFDs, unix.PollFd{Fd: int32(t.sendFD), Events: unix.POLLIN}) // POLLERR (a send stamp is waiting) comes regardless
	}
	if t.tcpFD >= 0 {
		t.pollFDs = append(t.pollFDs, unix.PollFd{Fd: int32(t.tcpFD), Events: unix.POLLIN})
	}
	return t, nil
}

func (t *linuxTransport) kernelStamps() bool { return t.stamped }

func (t *linuxTransport) close() {
	t.closedOnce.Do(func() {
		seen := map[int]bool{}
		for _, fd := range append([]int{t.icmpFD, t.sendFD, t.tcpFD, t.holdFD}, t.freshFDs...) {
			if fd >= 0 && !seen[fd] {
				seen[fd] = true
				closeFD(fd)
			}
		}
	})
}

// sourceFor is the address this host would send from to reach dst.
func sourceFor(dst net.IP) ([4]byte, error) {
	var out [4]byte
	c, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: dst, Port: 9})
	if err != nil {
		return out, fmt.Errorf("no route to %s: %w", dst, err)
	}
	defer c.Close()
	ip := c.LocalAddr().(*net.UDPAddr).IP.To4()
	if ip == nil {
		return out, errors.New("could not find a source address")
	}
	copy(out[:], ip)
	return out, nil
}

// reservePort binds a socket to the source port so nothing else on the host uses it while the trace runs. port 0 lets the kernel pick.
func reservePort(proto string, port int) (uint16, int, error) {
	typ := unix.SOCK_DGRAM
	if proto == "tcp" {
		typ = unix.SOCK_STREAM
	}
	fd, err := unix.Socket(unix.AF_INET, typ|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return 0, -1, err
	}
	if err := unix.Bind(fd, &unix.SockaddrInet4{Port: port}); err != nil {
		closeFD(fd)
		return 0, -1, fmt.Errorf("source port %d is not free: %w", port, err)
	}
	sa, err := unix.Getsockname(fd)
	if err != nil {
		closeFD(fd)
		return 0, -1, err
	}
	return uint16(sa.(*unix.SockaddrInet4).Port), fd, nil
}

// sendToDest sends a SYN that is meant to reach the destination from a source port nothing has used before. A server that still holds a
// half-open connection from an earlier SYN of the same flow (our reset did not clear it) ignores new SYNs from that port and only repeats
// its first SYN-ACK on a timer, so probing it again from the flow's own port would count almost every probe as lost. The routers on the way
// only see the port in the packet they quote, so they are still probed from the flow's port, which keeps the path the flow takes.
func (t *linuxTransport) sendToDest(ttl int, id uint16) (int64, error) {
	if t.proto != "tcp" {
		return t.send(ttl, id)
	}
	port, fd, err := reservePort("tcp", 0)
	if err != nil {
		return t.send(ttl, id)
	}
	t.freshFDs = append(t.freshFDs, fd)
	t.freshPorts = append(t.freshPorts, port)
	p := buildSYN(t.pkt, t.src, t.dst, port, t.dport, ttl, id, t.nonce)
	now := time.Now().UnixNano()
	if err := unix.Sendto(t.sendFD, p, 0, t.sendSA); err != nil {
		return 0, err
	}
	t.sendIDs = append(t.sendIDs, id)
	return now, nil
}

func (t *linuxTransport) send(ttl int, id uint16) (int64, error) {
	var p []byte
	switch t.proto {
	case "icmp":
		p = echoRequest(t.pkt, t.echoID, id, 56)
		if err := unix.SetsockoptInt(t.sendFD, unix.IPPROTO_IP, unix.IP_TTL, ttl); err != nil {
			return 0, err
		}
	case "udp":
		p = buildUDP(t.pkt, t.src, t.dst, t.sport, t.dport, ttl, id)
	default:
		p = buildSYN(t.pkt, t.src, t.dst, t.sport, t.dport, ttl, id, t.nonce)
	}
	now := time.Now().UnixNano()
	if err := unix.Sendto(t.sendFD, p, 0, t.sendSA); err != nil {
		return 0, err
	}
	t.sendIDs = append(t.sendIDs, id)
	return now, nil
}

func (t *linuxTransport) next(deadline time.Time) (probeEvent, bool, error) {
	for {
		if len(t.pending) > 0 {
			ev := t.pending[0]
			t.pending = t.pending[1:]
			return ev, true, nil
		}
		ms := int(time.Until(deadline).Milliseconds()) + 1
		if ms < 0 {
			ms = 0
		}
		for i := range t.pollFDs {
			t.pollFDs[i].Revents = 0
		}
		n, err := unix.Poll(t.pollFDs, ms)
		if err != nil && err != unix.EINTR {
			return probeEvent{}, false, err
		}
		if n > 0 {
			if t.stamped {
				t.drainSendStamps()
			}
			t.readAll(t.icmpFD, false)
			if t.tcpFD >= 0 {
				t.readAll(t.tcpFD, true)
			}
			continue
		}
		return probeEvent{}, false, nil
	}
}

// readAll takes everything waiting on fd.
func (t *linuxTransport) readAll(fd int, isTCP bool) {
	for {
		n, oobn, _, _, err := unix.Recvmsg(fd, t.buf, t.oob, unix.MSG_DONTWAIT)
		if err != nil {
			return
		}
		user := time.Now().UnixNano()
		ts := int64(0)
		if t.stamped {
			ts, _, _ = kernelStamp(t.oob[:oobn])
		}
		if ts == 0 {
			ts = user
		}
		var ev probeEvent
		var ok bool
		if isTCP {
			ev, ok = t.parseTCPReply(t.buf[:n])
		} else {
			ev, ok = t.parseICMPReply(t.buf[:n])
		}
		if ok {
			ev.rxNs = ts
			t.pending = append(t.pending, ev)
		}
	}
}

// drainSendStamps collects the kernel's send times waiting on the error queue of the send socket.
func (t *linuxTransport) drainSendStamps() {
	var b [1]byte
	for {
		_, oobn, _, _, err := unix.Recvmsg(t.sendFD, b[:], t.oob, unix.MSG_ERRQUEUE|unix.MSG_DONTWAIT)
		if err != nil {
			return
		}
		if ts, key, isTx := kernelStamp(t.oob[:oobn]); isTx && ts != 0 && int(key) < len(t.sendIDs) {
			t.pending = append(t.pending, probeEvent{id: t.sendIDs[key], txNs: ts})
		}
	}
}

// kernelStamp finds the kernel's software timestamp in the control messages of a packet, and, on a send-timestamp report, the key of the send.
func kernelStamp(oob []byte) (ts int64, key uint32, isTx bool) {
	cm, err := unix.ParseSocketControlMessage(oob)
	if err != nil {
		return
	}
	for _, m := range cm {
		switch {
		case m.Header.Level == unix.SOL_SOCKET && m.Header.Type == unix.SCM_TIMESTAMPING && len(m.Data) >= int(unsafe.Sizeof(unix.Timespec{})):
			ts = (*unix.Timespec)(unsafe.Pointer(&m.Data[0])).Nano()
		case m.Header.Level == unix.SOL_IP && m.Header.Type == unix.IP_RECVERR && len(m.Data) >= 16:
			if m.Data[4] == 4 { // SO_EE_ORIGIN_TIMESTAMPING
				isTx, key = true, binary.NativeEndian.Uint32(m.Data[12:16])
			}
		}
	}
	return
}

// parseICMPReply reads an IPv4 packet holding an ICMP message and matches it to a probe of this flow.
func (t *linuxTransport) parseICMPReply(b []byte) (probeEvent, bool) {
	if len(b) < 28 || b[0]>>4 != 4 || b[9] != 1 {
		return probeEvent{}, false
	}
	ihl := int(b[0]&0xf) * 4
	if len(b) < ihl+8 {
		return probeEvent{}, false
	}
	id, atTarget, ok := matchICMP(b[ihl:], t.proto, t.src, t.dst, t.echoID, t.sport, t.dport, t.nonce, [4]byte(b[12:16]))
	if !ok {
		if traceDebug() {
			t.logRejectedICMP(b, ihl)
		}
		return probeEvent{}, false
	}
	return probeEvent{id: id, from: net.IPv4(b[12], b[13], b[14], b[15]), atTarget: atTarget, echo: b[ihl] == 0}, true
}

// logRejectedICMP says what an ICMP error that quotes a packet to our destination looked like when it did not match a probe of this flow:
// a router's answer that was changed on the way (address or port rewritten) or that quotes too little shows up here.
func (t *linuxTransport) logRejectedICMP(b []byte, ihl int) {
	m := b[ihl:]
	if m[0] != 3 && m[0] != 11 && m[0] != 12 {
		return
	}
	in := m[8:]
	if len(in) < 28 || in[0]>>4 != 4 {
		return
	}
	qihl := int(in[0]&0xf) * 4
	if len(in) < qihl+8 || [4]byte(in[16:20]) != t.dst {
		return
	}
	q := in[qihl:]
	log.Printf("trace debug: unmatched ICMP type=%d code=%d from=%d.%d.%d.%d quoting proto=%d src=%d.%d.%d.%d sport=%d dport=%d seq=%#x (flow port %d, our source %v)",
		m[0], m[1], b[12], b[13], b[14], b[15], in[9], in[12], in[13], in[14], in[15], binary.BigEndian.Uint16(q[0:]), binary.BigEndian.Uint16(q[2:]), binary.BigEndian.Uint32(q[4:]), t.sport, t.src)
}

// parseTCPReply recognises the destination's SYN-ACK or reset to one of our SYNs.
func (t *linuxTransport) parseTCPReply(b []byte) (probeEvent, bool) {
	if len(b) < 40 || b[0]>>4 != 4 || b[9] != 6 {
		return probeEvent{}, false
	}
	ihl := int(b[0]&0xf) * 4
	if len(b) < ihl+20 || [4]byte(b[12:16]) != t.dst {
		return probeEvent{}, false
	}
	id, ok := matchTCPReply(b[ihl:], t.sport, t.dport, t.nonce)
	for i := 0; !ok && i < len(t.freshPorts); i++ {
		id, ok = matchTCPReply(b[ihl:], t.freshPorts[i], t.dport, t.nonce)
	}
	if !ok {
		if traceDebug() && len(b) >= ihl+20 {
			tcp := b[ihl:]
			log.Printf("trace debug: unmatched TCP from the destination: sport=%d dport=%d flags=%#02x seq=%d ack=%d (flow port %d, fresh %v, nonce %d, ttl %d)",
				binary.BigEndian.Uint16(tcp[0:]), binary.BigEndian.Uint16(tcp[2:]), tcp[13], binary.BigEndian.Uint32(tcp[4:]), binary.BigEndian.Uint32(tcp[8:]), t.sport, t.freshPorts, t.nonce, b[8])
		}
		return probeEvent{}, false
	}
	return probeEvent{id: id, from: net.IPv4(b[12], b[13], b[14], b[15]), atTarget: true}, true
}

// closeFD closes a descriptor that is being given up; nothing can be done about a failure.
func closeFD(fd int) { _ = unix.Close(fd) }
