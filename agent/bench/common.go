//go:build linux

package main

import (
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"sort"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

func die(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...); os.Exit(1) }

func htons(v uint16) uint16 { return v<<8 | v>>8 }

func cksum(b []byte) uint16 {
	var s uint32
	for i := 0; i+1 < len(b); i += 2 {
		s += uint32(b[i])<<8 | uint32(b[i+1])
	}
	if len(b)%2 == 1 {
		s += uint32(b[len(b)-1]) << 8
	}
	for s>>16 != 0 {
		s = s&0xffff + s>>16
	}
	return ^uint16(s)
}

func echoPkt(buf []byte, id, seq uint16, payload int) []byte {
	n := 8 + payload
	b := buf[:n]
	for i := range b {
		b[i] = 0
	}
	b[0] = 8
	binary.BigEndian.PutUint16(b[4:], id)
	binary.BigEndian.PutUint16(b[6:], seq)
	binary.BigEndian.PutUint16(b[2:], cksum(b))
	return b
}

func ip4(s string) [4]byte {
	var a [4]byte
	var x, y, z, w int
	fmt.Sscanf(s, "%d.%d.%d.%d", &x, &y, &z, &w)
	a[0], a[1], a[2], a[3] = byte(x), byte(y), byte(z), byte(w)
	return a
}
func ipStr(a [4]byte) string { return fmt.Sprintf("%d.%d.%d.%d", a[0], a[1], a[2], a[3]) }

// reply is one ICMP message that answers something we sent.
type reply struct {
	typ, code byte
	from      [4]byte
	id, seq   uint16 // of the echo it answers (echo reply, or the echo quoted in an error)
	sport     uint16 // of the UDP probe it quotes
	mtu       int    // next-hop MTU in a "fragmentation needed"
	kts       int64  // kernel receive time, ns since the epoch (0 when not asked for)
}

// parseIP reads an IPv4 packet holding an ICMP message. ok=false when it is not one we can use.
func parseICMP(b []byte) (r reply, ok bool) {
	if len(b) < 28 || b[0]>>4 != 4 || b[9] != 1 {
		return r, false
	}
	ihl := int(b[0]&0xf) * 4
	if len(b) < ihl+8 {
		return r, false
	}
	var from [4]byte
	copy(from[:], b[12:16])
	return icmpBody(b[ihl:], from)
}

// icmpBody reads an ICMP message that has no IP header in front of it (what the Go network poller hands back).
func icmpBody(m []byte, from [4]byte) (r reply, ok bool) {
	if len(m) < 8 {
		return r, false
	}
	r.from = from
	r.typ, r.code = m[0], m[1]
	switch r.typ {
	case 0:
		r.id, r.seq = binary.BigEndian.Uint16(m[4:]), binary.BigEndian.Uint16(m[6:])
		return r, true
	case 3, 11:
		if r.typ == 3 && r.code == 4 {
			r.mtu = int(binary.BigEndian.Uint16(m[6:]))
		}
		in := m[8:]
		if len(in) < 28 || in[0]>>4 != 4 {
			return r, false
		}
		iihl := int(in[0]&0xf) * 4
		if len(in) < iihl+8 {
			return r, false
		}
		switch in[9] {
		case 1:
			r.id, r.seq = binary.BigEndian.Uint16(in[iihl+4:]), binary.BigEndian.Uint16(in[iihl+6:])
		case 17:
			r.sport = binary.BigEndian.Uint16(in[iihl:])
		}
		return r, true
	}
	return r, false
}

func rawICMP(stamp bool) int {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW, unix.IPPROTO_ICMP)
	if err != nil {
		die("raw socket: %v", err)
	}
	unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, 4<<20)
	if stamp {
		// the kernel stamps each packet as it leaves and as it arrives, so no userspace delay (a thread waking up, a GC pause) is in the RTT
		fl := unix.SOF_TIMESTAMPING_TX_SOFTWARE | unix.SOF_TIMESTAMPING_RX_SOFTWARE | unix.SOF_TIMESTAMPING_SOFTWARE |
			unix.SOF_TIMESTAMPING_OPT_ID | unix.SOF_TIMESTAMPING_OPT_TSONLY
		if err := unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_TIMESTAMPING, fl); err != nil {
			die("SO_TIMESTAMPING: %v", err)
		}
	}
	return fd
}

func rcvTimeout(fd int, d time.Duration) {
	tv := unix.NsecToTimeval(d.Nanoseconds())
	unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &tv)
}

// kernelStamp finds the kernel's software timestamp in the control messages of a packet, and, on a send-timestamp report, the id of the send.
func kernelStamp(oob []byte) (ts int64, sendID uint32, isTx bool) {
	cm, err := unix.ParseSocketControlMessage(oob)
	if err != nil {
		return
	}
	for _, m := range cm {
		switch {
		case m.Header.Level == unix.SOL_SOCKET && (m.Header.Type == unix.SCM_TIMESTAMPING || m.Header.Type == unix.SCM_TIMESTAMPNS) && len(m.Data) >= 16:
			t := (*unix.Timespec)(unsafe.Pointer(&m.Data[0]))
			ts = t.Nano()
		case m.Header.Level == unix.SOL_IP && m.Header.Type == unix.IP_RECVERR && len(m.Data) >= 16:
			if m.Data[4] == 4 { // SO_EE_ORIGIN_TIMESTAMPING
				isTx, sendID = true, *(*uint32)(unsafe.Pointer(&m.Data[12]))
			}
		}
	}
	return
}

// recv reads one datagram; timeout and interrupts come back as n=0 with nil error.
func recv(fd int, buf, oob []byte) (n int, kts int64, err error) {
	n, oobn, _, _, err := unix.Recvmsg(fd, buf, oob, 0)
	if err != nil {
		if err == unix.EAGAIN || err == unix.EINTR {
			return 0, 0, nil
		}
		return 0, 0, err
	}
	kts, _, _ = kernelStamp(oob[:oobn])
	return n, kts, nil
}

// drainTx collects the kernel's send timestamps that are waiting on the socket's error queue.
func drainTx(fd int, oob []byte, put func(id uint32, ts int64)) {
	var b [1]byte
	for {
		_, oobn, _, _, err := unix.Recvmsg(fd, b[:], oob, unix.MSG_ERRQUEUE|unix.MSG_DONTWAIT)
		if err != nil {
			return
		}
		if ts, id, tx := kernelStamp(oob[:oobn]); tx && ts != 0 {
			put(id, ts)
		}
	}
}

// ---- statistics ----

func pct(v []float64, p float64) float64 {
	if len(v) == 0 {
		return math.NaN()
	}
	s := append([]float64(nil), v...)
	sort.Float64s(s)
	i := p * float64(len(s)-1)
	lo := int(math.Floor(i))
	hi := int(math.Ceil(i))
	return s[lo] + (s[hi]-s[lo])*(i-float64(lo))
}
func mean(v []float64) float64 {
	if len(v) == 0 {
		return math.NaN()
	}
	t := 0.0
	for _, x := range v {
		t += x
	}
	return t / float64(len(v))
}
func stdev(v []float64) float64 {
	if len(v) < 2 {
		return 0
	}
	m := mean(v)
	t := 0.0
	for _, x := range v {
		t += (x - m) * (x - m)
	}
	return math.Sqrt(t / float64(len(v)-1))
}
func minOf(v []float64) float64 {
	m := math.Inf(1)
	for _, x := range v {
		m = math.Min(m, x)
	}
	return m
}
func maxOf(v []float64) float64 {
	m := math.Inf(-1)
	for _, x := range v {
		m = math.Max(m, x)
	}
	return m
}
