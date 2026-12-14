package main

// HTTP/3 availability without a QUIC stack: one datagram that a QUIC server must answer.
//
// A QUIC client's first datagram carries a version. When the server does not support it, RFC 9000 §6.1 has it
// answer with a Version Negotiation packet listing the versions it does support, provided the datagram was at
// least 1200 bytes. Sending a reserved version (the 0x?a?a?a?a pattern, §15) therefore asks any QUIC server on
// the port to say which versions it speaks, with no handshake, no keys and no state on either side. The answer
// tells whether HTTP/3 can be reached over UDP from here (a firewall that drops UDP 443 is the usual reason it
// cannot) and how long the round trip took; it is not an HTTP/3 request.

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"
)

// quicGrease is a reserved version no server implements (RFC 9000 §15), so every QUIC server answers it with
// Version Negotiation.
const quicGrease = 0x1a2a3a4a

type quicAnswer struct {
	Versions []string
	RTT      time.Duration
	Addr     string
}

// quicProbe sends the datagram to addr (host:port) and waits for the server's version list.
func quicProbe(ctx context.Context, addr string, timeout time.Duration) (quicAnswer, error) {
	var d net.Dialer
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return quicAnswer{}, err
	}
	defer conn.Close()
	dcid, scid := make([]byte, 8), make([]byte, 8)
	_, _ = rand.Read(dcid)
	_, _ = rand.Read(scid)
	pkt := quicInitialProbe(dcid, scid)
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)
	buf := make([]byte, 1500)
	start := time.Now()
	// UDP can lose the datagram itself: send it again every 300 ms until the deadline
	for {
		if _, err := conn.Write(pkt); err != nil {
			return quicAnswer{}, err
		}
		_ = conn.SetReadDeadline(minTime(deadline, time.Now().Add(300*time.Millisecond)))
		n, err := conn.Read(buf)
		if err == nil {
			if v, ok := parseVersionNegotiation(buf[:n], dcid, scid); ok {
				return quicAnswer{Versions: v, RTT: time.Since(start), Addr: conn.RemoteAddr().String()}, nil
			}
			continue // something else answered; keep listening
		}
		var ne net.Error
		if errors.As(err, &ne) && ne.Timeout() && time.Now().Before(deadline) {
			continue
		}
		if errors.As(err, &ne) && ne.Timeout() {
			return quicAnswer{}, fmt.Errorf("no QUIC answer within %s", timeout)
		}
		return quicAnswer{}, err // a refusal (ICMP port unreachable) comes back as an error on a connected socket
	}
}

// quicInitialProbe is a long-header packet with the reserved version, padded to the 1200 bytes a server needs
// before it may answer (RFC 9000 §14.1).
func quicInitialProbe(dcid, scid []byte) []byte {
	p := make([]byte, 0, 1200)
	p = append(p, 0xc0) // long header, fixed bit
	p = binary.BigEndian.AppendUint32(p, quicGrease)
	p = append(p, byte(len(dcid)))
	p = append(p, dcid...)
	p = append(p, byte(len(scid)))
	p = append(p, scid...)
	return append(p, make([]byte, 1200-len(p))...)
}

// parseVersionNegotiation reads the server's answer: version 0, our connection ids echoed back swapped, then the
// versions it supports (RFC 9000 §17.2.1). Reserved versions a server lists to keep clients honest are left out.
func parseVersionNegotiation(b, dcid, scid []byte) ([]string, bool) {
	if len(b) < 7 || b[0]&0x80 == 0 || binary.BigEndian.Uint32(b[1:5]) != 0 {
		return nil, false
	}
	i := 5
	read := func() ([]byte, bool) {
		if i >= len(b) {
			return nil, false
		}
		l := int(b[i])
		i++
		if i+l > len(b) {
			return nil, false
		}
		v := b[i : i+l]
		i += l
		return v, true
	}
	gotD, ok1 := read()
	gotS, ok2 := read()
	if !ok1 || !ok2 || string(gotD) != string(scid) || string(gotS) != string(dcid) {
		return nil, false
	}
	var out []string
	for ; i+4 <= len(b); i += 4 {
		v := binary.BigEndian.Uint32(b[i:])
		if v&0x0f0f0f0f == 0x0a0a0a0a {
			continue
		}
		out = append(out, quicVersionName(v))
	}
	return out, len(out) > 0
}

func quicVersionName(v uint32) string {
	switch {
	case v == 0x00000001:
		return "QUIC v1"
	case v == 0x6b3343cf:
		return "QUIC v2"
	case v>>8 == 0xff0000:
		return fmt.Sprintf("draft-%d", v&0xff)
	}
	return fmt.Sprintf("0x%08x", v)
}

// altSvcH3 reads an Alt-Svc header for an HTTP/3 offer and the port it names ("" for the same port).
func altSvcH3(h string) (bool, string) {
	for _, part := range strings.Split(h, ",") {
		part = strings.TrimSpace(part)
		if !strings.HasPrefix(part, "h3=") {
			continue
		}
		v := strings.Trim(strings.SplitN(strings.TrimPrefix(part, "h3="), ";", 2)[0], `"`)
		if i := strings.LastIndex(v, ":"); i >= 0 {
			return true, v[i+1:]
		}
		return true, ""
	}
	return false, ""
}

// http3Report is what an HTTPS check says about HTTP/3: whether the site offers it (Alt-Svc) and, when the check
// asks, whether a QUIC server answers on UDP from here. host is the server's address the TCP connection used.
func http3Report(ctx context.Context, mode, altSvc, host, port string, proxied bool) (map[string]any, string) {
	adv, advPort := altSvcH3(altSvc)
	r := map[string]any{"advertised": adv}
	if adv && advPort != "" {
		port = advPort
	}
	if mode != "report" && mode != "require" {
		if !adv {
			return nil, ""
		}
		return r, ""
	}
	if proxied {
		r["note"] = "not tried: this check goes through a proxy, and HTTP/3 does not pass through one"
		return r, ""
	}
	if host == "" {
		r["note"] = "not tried: the server's address is not known"
		return r, ""
	}
	a, err := quicProbe(ctx, net.JoinHostPort(host, port), 2*time.Second)
	if err != nil {
		r["answered"] = false
		r["note"] = err.Error()
		if mode == "require" {
			return r, fmt.Sprintf("no HTTP/3 (QUIC) answer from %s on UDP: %v", net.JoinHostPort(host, port), err)
		}
		return r, ""
	}
	r["answered"], r["versions"], r["rtt_ms"], r["address"] = true, a.Versions, tenth(a.RTT), a.Addr
	return r, ""
}
