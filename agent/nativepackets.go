package main

import (
	"encoding/binary"
	"time"
)

// Packet building and reading for the built-in prober. Nothing here touches a socket, so it is tested without privileges.

func inetChecksum(parts ...[]byte) uint16 {
	var s uint32
	var odd bool
	var carry byte
	for _, b := range parts {
		for _, c := range b {
			if odd {
				s += uint32(carry)<<8 | uint32(c)
				odd = false
			} else {
				carry, odd = c, true
			}
		}
	}
	if odd {
		s += uint32(carry) << 8
	}
	for s>>16 != 0 {
		s = s&0xffff + s>>16
	}
	return ^uint16(s)
}

// echoRequest builds an ICMP echo request (no IP header) with a payload of the given size.
func echoRequest(buf []byte, id, seq uint16, payload int) []byte {
	b := buf[:8+payload]
	clear(b)
	b[0] = 8
	binary.BigEndian.PutUint16(b[4:], id)
	binary.BigEndian.PutUint16(b[6:], seq)
	for i := 8; i < len(b); i++ {
		b[i] = byte(i)
	}
	binary.BigEndian.PutUint16(b[2:], inetChecksum(b))
	return b
}

// ipHeader writes a 20-byte IPv4 header. The kernel fills in the length and checksum of a header-included packet.
func ipHeader(b []byte, src, dst [4]byte, proto byte, ttl int, id uint16, total int) {
	b[0] = 0x45
	b[1] = 0
	binary.BigEndian.PutUint16(b[2:], uint16(total))
	binary.BigEndian.PutUint16(b[4:], id)
	binary.BigEndian.PutUint16(b[6:], 0)
	b[8], b[9] = byte(ttl), proto
	b[10], b[11] = 0, 0
	copy(b[12:], src[:])
	copy(b[16:], dst[:])
}

func pseudoHeader(src, dst [4]byte, proto byte, length int) []byte {
	p := make([]byte, 12)
	copy(p, src[:])
	copy(p[4:], dst[:])
	p[9] = proto
	binary.BigEndian.PutUint16(p[10:], uint16(length))
	return p
}

// buildUDP builds an IP+UDP probe. The probe number is the IP identification, which a router quotes back in its error.
func buildUDP(buf []byte, src, dst [4]byte, sport, dport uint16, ttl int, id uint16) []byte {
	const payload = 8
	n := 20 + 8 + payload
	b := buf[:n]
	clear(b)
	ipHeader(b, src, dst, 17, ttl, id, n)
	u := b[20:]
	binary.BigEndian.PutUint16(u[0:], sport)
	binary.BigEndian.PutUint16(u[2:], dport)
	binary.BigEndian.PutUint16(u[4:], uint16(8+payload))
	cs := inetChecksum(pseudoHeader(src, dst, 17, 8+payload), u)
	if cs == 0 {
		cs = 0xffff
	}
	binary.BigEndian.PutUint16(u[6:], cs)
	return b
}

// buildSYN builds an IP+TCP SYN that looks like the one a Linux host sends (don't-fragment, the usual options, a full window), because
// firewalls and edge routers treat a bare option-less SYN as a scan and drop it, which is exactly the kind of answer a traceroute is after.
// The probe number is in the IP identification and the high half of the sequence number; the low half is a per-flow nonce, so the
// destination's answer (acknowledging sequence+1) can be matched to the probe and to this flow.
func buildSYN(buf []byte, src, dst [4]byte, sport, dport uint16, ttl int, id, nonce uint16) []byte {
	const tcpLen = 40 // 20 bytes of header and 20 of options
	n := 20 + tcpLen
	b := buf[:n]
	clear(b)
	ipHeader(b, src, dst, 6, ttl, id, n)
	binary.BigEndian.PutUint16(b[6:], 0x4000) // don't fragment
	t := b[20:]
	binary.BigEndian.PutUint16(t[0:], sport)
	binary.BigEndian.PutUint16(t[2:], dport)
	binary.BigEndian.PutUint32(t[4:], uint32(id)<<16|uint32(nonce))
	t[12] = 10 << 4
	t[13] = 0x02 // SYN
	binary.BigEndian.PutUint16(t[14:], 64240)
	o := t[20:]
	o[0], o[1] = 2, 4 // maximum segment size 1460
	binary.BigEndian.PutUint16(o[2:], 1460)
	o[4], o[5] = 4, 2  // selective acknowledgements allowed
	o[6], o[7] = 8, 10 // timestamps
	binary.BigEndian.PutUint32(o[8:], uint32(time.Now().UnixMilli()))
	o[16] = 1                     // padding
	o[17], o[18], o[19] = 3, 3, 7 // window scale 7
	binary.BigEndian.PutUint16(t[16:], inetChecksum(pseudoHeader(src, dst, 6, tcpLen), t))
	return b
}

// matchICMP reads an ICMP message (no IP header) and, when it answers a probe of this flow, returns the probe number and whether it came
// from the destination. outerFrom is the address that sent the message.
func matchICMP(m []byte, proto string, src, dst [4]byte, echoID, sport, dport, nonce uint16, outerFrom [4]byte) (id uint16, atTarget, ok bool) {
	if len(m) < 8 {
		return 0, false, false
	}
	typ := m[0]
	switch {
	case typ == 0 && proto == "icmp": // echo reply
		if binary.BigEndian.Uint16(m[4:]) != echoID {
			return 0, false, false
		}
		return binary.BigEndian.Uint16(m[6:]), outerFrom == dst, true
	case typ == 3 || typ == 11 || typ == 12:
		in := m[8:]
		if len(in) < 28 || in[0]>>4 != 4 {
			return 0, false, false
		}
		ihl := int(in[0]&0xf) * 4
		if len(in) < ihl+8 || [4]byte(in[16:20]) != dst {
			return 0, false, false
		}
		q := in[ihl:]
		switch {
		case proto == "icmp" && in[9] == 1 && q[0] == 8:
			if binary.BigEndian.Uint16(q[4:]) != echoID {
				return 0, false, false
			}
			id = binary.BigEndian.Uint16(q[6:])
		case proto == "udp" && in[9] == 17:
			if binary.BigEndian.Uint16(q[0:]) != sport || binary.BigEndian.Uint16(q[2:]) != dport {
				return 0, false, false
			}
			id = binary.BigEndian.Uint16(in[4:])
		case proto == "tcp" && in[9] == 6:
			if binary.BigEndian.Uint16(q[0:]) != sport || binary.BigEndian.Uint16(q[2:]) != dport {
				return 0, false, false
			}
			seq := binary.BigEndian.Uint32(q[4:])
			if uint16(seq) != nonce {
				return 0, false, false
			}
			id = uint16(seq >> 16)
		default:
			return 0, false, false
		}
		return id, typ == 3 && outerFrom == dst, true
	}
	return 0, false, false
}

// matchTCPReply recognises the destination's answer to a SYN of this flow: a SYN-ACK or a reset acknowledging sequence+1.
func matchTCPReply(t []byte, sport, dport, nonce uint16) (id uint16, ok bool) {
	if len(t) < 20 || binary.BigEndian.Uint16(t[0:]) != dport || binary.BigEndian.Uint16(t[2:]) != sport {
		return 0, false
	}
	flags := t[13]
	if flags&0x04 == 0 && flags&0x12 != 0x12 { // neither a reset nor a SYN-ACK
		return 0, false
	}
	if flags&0x10 == 0 {
		return 0, false
	}
	ack := binary.BigEndian.Uint32(t[8:]) - 1
	if uint16(ack) != nonce {
		return 0, false
	}
	return uint16(ack >> 16), true
}
