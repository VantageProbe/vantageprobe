package main

import (
	"encoding/binary"
	"testing"
	"time"
)

// The tests in this file pin the bytes that go on the wire and the rules for deciding that a reply is ours. A probe that matches
// somebody else's reply reports a hop that is not on the path, and one that rejects its own reply reports loss that is not there.

func TestInetChecksumEdges(t *testing.T) {
	cases := []struct {
		name  string
		parts [][]byte
		want  uint16
	}{
		{"nothing", nil, 0xffff},
		{"one odd byte is padded on the right", [][]byte{{0xab}}, ^uint16(0xab00)},
		{"carries fold back in", [][]byte{{0xff, 0xff, 0x00, 0x01}}, ^uint16(0x0001)},
		{"a carry from the fold carries again", [][]byte{{0xff, 0xff, 0xff, 0xff, 0x00, 0x02}}, ^uint16(0x0002)},
		{"an odd byte that ends one part pairs with the first byte of the next", [][]byte{{0x12}, {0x34, 0x56}}, ^uint16(0x1234 + 0x5600)},
	}
	for _, c := range cases {
		if got := inetChecksum(c.parts...); got != c.want {
			t.Errorf("%s: %#04x, want %#04x", c.name, got, c.want)
		}
	}
}

func TestEchoRequestLayout(t *testing.T) {
	for _, payload := range []int{0, 1, 56, 57} {
		b := echoRequest(make([]byte, 128), 0x1234, 0x5678, payload)
		if len(b) != 8+payload {
			t.Fatalf("payload %d: length %d", payload, len(b))
		}
		if b[0] != 8 || b[1] != 0 {
			t.Errorf("payload %d: type/code %d/%d, want an echo request 8/0", payload, b[0], b[1])
		}
		if binary.BigEndian.Uint16(b[4:]) != 0x1234 || binary.BigEndian.Uint16(b[6:]) != 0x5678 {
			t.Errorf("payload %d: id/sequence %x/%x", payload, b[4:6], b[6:8])
		}
		for i := 8; i < len(b); i++ {
			if b[i] != byte(i) {
				t.Fatalf("payload %d: byte %d is %d, want the position", payload, i, b[i])
			}
		}
		if inetChecksum(b) != 0 {
			t.Errorf("payload %d: checksum does not verify", payload)
		}
	}
	// the buffer is reused between probes: nothing of the last packet may survive in this one
	buf := make([]byte, 128)
	for i := range buf {
		buf[i] = 0xee
	}
	b := echoRequest(buf, 1, 2, 0)
	if b[1] != 0 || b[2] == 0xee && b[3] == 0xee {
		t.Errorf("stale bytes in a reused buffer: %x", b)
	}
}

func TestIPHeaderFields(t *testing.T) {
	b := make([]byte, 60)
	ipHeader(b, tSrc, tDst, 6, 17, 0xa1b2, 60)
	if b[0] != 0x45 {
		t.Errorf("version and header length %#x, want 0x45", b[0])
	}
	if b[8] != 17 || b[9] != 6 {
		t.Errorf("ttl %d protocol %d", b[8], b[9])
	}
	if binary.BigEndian.Uint16(b[4:]) != 0xa1b2 {
		t.Errorf("identification %x", b[4:6])
	}
	if [4]byte(b[12:16]) != tSrc || [4]byte(b[16:20]) != tDst {
		t.Errorf("addresses %v -> %v", b[12:16], b[16:20])
	}
	if binary.BigEndian.Uint16(b[2:]) != 60 {
		t.Errorf("total length %d", binary.BigEndian.Uint16(b[2:]))
	}
}

// option is one TCP option as it appears on the wire.
type option struct {
	kind byte
	data []byte
}

// parseOptions walks a TCP options area the way a receiver does. A length that runs off the end or is shorter than its own header fails.
func parseOptions(t *testing.T, b []byte) []option {
	t.Helper()
	var out []option
	for i := 0; i < len(b); {
		switch b[i] {
		case 0:
			return out // end of options
		case 1:
			out = append(out, option{kind: 1})
			i++
		default:
			if i+1 >= len(b) || b[i+1] < 2 || i+int(b[i+1]) > len(b) {
				t.Fatalf("option at %d runs off the end: % x", i, b)
			}
			out = append(out, option{kind: b[i], data: b[i+2 : i+int(b[i+1])]})
			i += int(b[i+1])
		}
	}
	return out
}

func TestBuildSYNIsAWellFormedSYN(t *testing.T) {
	const nonce, id = 0xbeef, 0x0203
	before := time.Now().UnixMilli()
	p := buildSYN(make([]byte, 128), tSrc, tDst, 40001, 443, 3, id, nonce)
	after := time.Now().UnixMilli()

	if len(p) != 60 {
		t.Fatalf("length %d, want 20 IP + 20 TCP + 20 options", len(p))
	}
	// the IP header: don't fragment, and not a fragment
	if p[0] != 0x45 || p[9] != 6 || p[8] != 3 {
		t.Errorf("ip header: %x", p[:20])
	}
	if flags := binary.BigEndian.Uint16(p[6:]); flags != 0x4000 {
		t.Errorf("flags and fragment offset %#04x, want only don't-fragment", flags)
	}
	if binary.BigEndian.Uint16(p[2:]) != 60 || binary.BigEndian.Uint16(p[4:]) != id {
		t.Errorf("total length %d id %#x", binary.BigEndian.Uint16(p[2:]), binary.BigEndian.Uint16(p[4:]))
	}
	tcp := p[20:]
	if binary.BigEndian.Uint16(tcp[0:]) != 40001 || binary.BigEndian.Uint16(tcp[2:]) != 443 {
		t.Errorf("ports %x %x", tcp[0:2], tcp[2:4])
	}
	// the probe is identified by its sequence number, and nothing is acknowledged
	if seq := binary.BigEndian.Uint32(tcp[4:]); seq != id<<16|nonce {
		t.Errorf("sequence %#x", seq)
	}
	if binary.BigEndian.Uint32(tcp[8:]) != 0 {
		t.Errorf("acknowledgement number %x on a SYN", tcp[8:12])
	}
	if tcp[13] != 0x02 {
		t.Errorf("flags %#x, want only SYN", tcp[13])
	}
	if binary.BigEndian.Uint16(tcp[14:]) != 64240 {
		t.Errorf("window %d, want what a Linux client advertises", binary.BigEndian.Uint16(tcp[14:]))
	}
	if binary.BigEndian.Uint16(tcp[18:]) != 0 {
		t.Errorf("urgent pointer %x", tcp[18:20])
	}

	// the header length says where the options end, and the options fill that space exactly
	if hdr := int(tcp[12]>>4) * 4; hdr != 40 {
		t.Fatalf("data offset says %d bytes of header, the packet has 40", hdr)
	}
	opts := parseOptions(t, tcp[20:40])
	var kinds []byte
	for _, o := range opts {
		kinds = append(kinds, o.kind)
	}
	want := []byte{2, 4, 8, 1, 3} // MSS, SACK permitted, timestamps, NOP, window scale: the order Linux sends them
	if string(kinds) != string(want) {
		t.Fatalf("options %v, want %v", kinds, want)
	}
	if got := binary.BigEndian.Uint16(opts[0].data); got != 1460 {
		t.Errorf("maximum segment size %d", got)
	}
	if len(opts[1].data) != 0 {
		t.Errorf("SACK permitted carries data %x", opts[1].data)
	}
	if len(opts[2].data) != 8 {
		t.Fatalf("timestamp option carries %d bytes, want 8", len(opts[2].data))
	}
	// the value is the clock in milliseconds, modulo 2^32, read while the packet was being built
	if tsval := binary.BigEndian.Uint32(opts[2].data[0:]); tsval-uint32(before) > uint32(after-before) {
		t.Errorf("timestamp value %d is not the clock (%d..%d)", tsval, uint32(before), uint32(after))
	}
	if binary.BigEndian.Uint32(opts[2].data[4:]) != 0 {
		t.Errorf("timestamp echo reply %x on a SYN", opts[2].data[4:])
	}
	if len(opts[4].data) != 1 || opts[4].data[0] != 7 {
		t.Errorf("window scale %v, want 7", opts[4].data)
	}
	if inetChecksum(pseudoHeader(tSrc, tDst, 6, 40), tcp) != 0 {
		t.Error("tcp checksum does not verify")
	}
}

func TestBuildUDPLayout(t *testing.T) {
	p := buildUDP(make([]byte, 128), tSrc, tDst, 40001, 33434, 9, 0x0102)
	if len(p) != 36 {
		t.Fatalf("length %d, want 20 IP + 8 UDP + 8 payload", len(p))
	}
	if binary.BigEndian.Uint16(p[2:]) != 36 {
		t.Errorf("ip total length %d", binary.BigEndian.Uint16(p[2:]))
	}
	u := p[20:]
	if binary.BigEndian.Uint16(u[0:]) != 40001 || binary.BigEndian.Uint16(u[2:]) != 33434 {
		t.Errorf("ports %x %x", u[0:2], u[2:4])
	}
	if binary.BigEndian.Uint16(u[4:]) != 16 {
		t.Errorf("udp length %d, want header plus payload", binary.BigEndian.Uint16(u[4:]))
	}
	if inetChecksum(pseudoHeader(tSrc, tDst, 17, 16), u) != 0 {
		t.Error("udp checksum does not verify")
	}
}

// quoted builds the part of a probe that a router returns inside an ICMP error: its IP header and the first 8 bytes of what followed.
func quoted(proto byte, dst [4]byte, id uint16, ihl int, l4 []byte) []byte {
	in := make([]byte, ihl+len(l4))
	in[0] = 0x40 | byte(ihl/4)
	binary.BigEndian.PutUint16(in[4:], id)
	in[9] = proto
	copy(in[16:], dst[:])
	copy(in[ihl:], l4)
	return in
}

func tcpHead(sport, dport uint16, seq uint32) []byte {
	b := make([]byte, 8)
	binary.BigEndian.PutUint16(b[0:], sport)
	binary.BigEndian.PutUint16(b[2:], dport)
	binary.BigEndian.PutUint32(b[4:], seq)
	return b
}

func TestMatchICMPAcceptsOnlyAnswersToThisFlow(t *testing.T) {
	router := [4]byte{10, 0, 0, 254}
	other := [4]byte{10, 8, 8, 8}
	const sport, dport, nonce, echoID = 40001, 443, 0xbeef, 77
	udpQ := quoted(17, tDst, 0x0102, 20, tcpHead(sport, dport, 0)) // same first 4 bytes as UDP
	tcpQ := quoted(6, tDst, 0, 20, tcpHead(sport, dport, 0x0203<<16|nonce))
	echoQ := func() []byte {
		req := echoRequest(make([]byte, 64), echoID, 6, 0)
		return quoted(1, tDst, 0, 20, req[:8])
	}()

	type want struct {
		ok, at bool
		id     uint16
	}
	cases := []struct {
		name  string
		proto string
		msg   []byte
		from  [4]byte
		want  want
	}{
		{"udp time exceeded from a router", "udp", quote(11, 0, udpQ), router, want{true, false, 0x0102}},
		{"udp port unreachable from the destination ends the path", "udp", quote(3, 3, udpQ), tDst, want{true, true, 0x0102}},
		{"udp unreachable from a router in between does not end the path", "udp", quote(3, 1, udpQ), router, want{true, false, 0x0102}},
		{"time exceeded from the destination itself does not count as arriving", "udp", quote(11, 0, udpQ), tDst, want{true, false, 0x0102}},
		{"parameter problem is an answer too", "udp", quote(12, 0, udpQ), router, want{true, false, 0x0102}},
		{"source quench is not", "udp", quote(4, 0, udpQ), router, want{}},
		{"redirect is not", "udp", quote(5, 1, udpQ), router, want{}},
		{"a message too short to be ICMP", "udp", quote(11, 0, udpQ)[:7], router, want{}},
		{"quoted packet is not IPv4", "udp", quote(11, 0, append([]byte{0x65}, udpQ[1:]...)), router, want{}},
		{"quoted packet too short to hold a header and 8 bytes", "udp", quote(11, 0, udpQ[:27]), router, want{}},
		{"quoted packet went to another destination", "udp", quote(11, 0, quoted(17, other, 0x0102, 20, tcpHead(sport, dport, 0))), router, want{}},
		{"quoted packet is another protocol", "udp", quote(11, 0, tcpQ), router, want{}},
		{"another source port", "udp", quote(11, 0, quoted(17, tDst, 1, 20, tcpHead(sport+1, dport, 0))), router, want{}},
		{"another destination port", "udp", quote(11, 0, quoted(17, tDst, 1, 20, tcpHead(sport, dport+1, 0))), router, want{}},
		{"an IP header with options is skipped by its own length", "udp", quote(11, 0, quoted(17, tDst, 0x0102, 24, tcpHead(sport, dport, 0))), router, want{true, false, 0x0102}},

		{"tcp time exceeded carries the probe number in the sequence", "tcp", quote(11, 0, tcpQ), router, want{true, false, 0x0203}},
		{"tcp: another nonce", "tcp", quote(11, 0, quoted(6, tDst, 0, 20, tcpHead(sport, dport, 0x0203<<16|nonce+1))), router, want{}},
		{"tcp: another source port", "tcp", quote(11, 0, quoted(6, tDst, 0, 20, tcpHead(sport+1, dport, 0x0203<<16|nonce))), router, want{}},
		{"tcp: another destination port", "tcp", quote(11, 0, quoted(6, tDst, 0, 20, tcpHead(sport, dport+1, 0x0203<<16|nonce))), router, want{}},
		{"tcp: a quoted UDP packet", "tcp", quote(11, 0, udpQ), router, want{}},
		{"tcp unreachable from the destination", "tcp", quote(3, 3, tcpQ), tDst, want{true, true, 0x0203}},

		{"icmp: a router quoting our echo request", "icmp", quote(11, 0, echoQ), router, want{true, false, 6}},
		{"icmp: another process's echo id", "icmp", quote(11, 0, func() []byte {
			req := echoRequest(make([]byte, 64), echoID+1, 6, 0)
			return quoted(1, tDst, 0, 20, req[:8])
		}()), router, want{}},
		{"icmp: a quoted packet that is not an echo request", "icmp", quote(11, 0, func() []byte {
			q := append([]byte{}, echoQ...)
			q[20] = 0
			return q
		}()), router, want{}},
		{"icmp: a quoted TCP packet", "icmp", quote(11, 0, tcpQ), router, want{}},
	}
	for _, c := range cases {
		id, at, ok := matchICMP(c.msg, c.proto, tSrc, tDst, echoID, sport, dport, nonce, c.from)
		if got := (want{ok, at, id}); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}

	// echo replies
	reply := echoRequest(make([]byte, 64), echoID, 5, 0)
	reply[0] = 0
	if id, at, ok := matchICMP(reply, "icmp", tSrc, tDst, echoID, 0, 0, 0, tDst); !ok || !at || id != 5 {
		t.Errorf("echo reply from the destination: id=%d at=%v ok=%v", id, at, ok)
	}
	if _, at, ok := matchICMP(reply, "icmp", tSrc, tDst, echoID, 0, 0, 0, other); !ok || at {
		t.Errorf("an echo reply from another address is still ours but is not the destination: at=%v ok=%v", at, ok)
	}
	if _, _, ok := matchICMP(reply, "udp", tSrc, tDst, echoID, 0, 0, 0, tDst); ok {
		t.Error("an echo reply answered a UDP trace")
	}
	if _, _, ok := matchICMP(reply[:7], "icmp", tSrc, tDst, echoID, 0, 0, 0, tDst); ok {
		t.Error("a truncated echo reply matched")
	}
}

func TestMatchTCPReplyOnlyAnswersOurSYN(t *testing.T) {
	const sport, dport, nonce = 40001, 443, 0xbeef
	const seq = 0x0203<<16 | nonce
	reply := func(flags byte, mut func(b []byte)) []byte {
		b := make([]byte, 20)
		binary.BigEndian.PutUint16(b[0:], dport)
		binary.BigEndian.PutUint16(b[2:], sport)
		binary.BigEndian.PutUint32(b[8:], seq+1)
		b[13] = flags
		if mut != nil {
			mut(b)
		}
		return b
	}
	cases := []struct {
		name string
		b    []byte
		ok   bool
	}{
		{"SYN-ACK", reply(0x12, nil), true},
		{"RST-ACK", reply(0x14, nil), true},
		{"a FIN-ACK is not an answer to a SYN", reply(0x11, nil), false},
		{"a bare ACK", reply(0x10, nil), false},
		{"a SYN without ACK", reply(0x02, nil), false},
		{"a RST that acknowledges nothing", reply(0x04, nil), false},
		{"PSH-ACK", reply(0x18, nil), false},
		{"another source port", reply(0x12, func(b []byte) { binary.BigEndian.PutUint16(b[2:], sport+1) }), false},
		{"another destination port", reply(0x12, func(b []byte) { binary.BigEndian.PutUint16(b[0:], dport+1) }), false},
		{"acknowledges another nonce", reply(0x12, func(b []byte) { binary.BigEndian.PutUint32(b[8:], seq+2) }), false},
		{"acknowledges the sequence itself, not sequence+1", reply(0x12, func(b []byte) { binary.BigEndian.PutUint32(b[8:], seq) }), false},
		{"truncated", reply(0x12, nil)[:19], false},
	}
	for _, c := range cases {
		id, ok := matchTCPReply(c.b, sport, dport, nonce)
		if ok != c.ok {
			t.Errorf("%s: ok=%v, want %v", c.name, ok, c.ok)
		}
		if ok && id != 0x0203 {
			t.Errorf("%s: probe number %#x, want 0x0203", c.name, id)
		}
	}
}
