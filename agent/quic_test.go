package main

import (
	"context"
	"encoding/binary"
	"net"
	"strings"
	"testing"
	"time"
)

// a fake QUIC server: answers a long-header datagram of 1200 bytes or more with Version Negotiation, as RFC 9000
// §6.1 requires, listing v1, v2, a draft and a reserved version
func fakeQUIC(t *testing.T, answer bool) string {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 2000)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if !answer || n < 1200 || buf[0]&0x80 == 0 {
				continue
			}
			dl := int(buf[5])
			dcid := buf[6 : 6+dl]
			sl := int(buf[6+dl])
			scid := buf[7+dl : 7+dl+sl]
			// noise first: something that is not an answer to us
			_, _ = pc.WriteTo([]byte{0x40, 1, 2, 3}, from)
			vn := []byte{0x80 | 0x2a, 0, 0, 0, 0, byte(len(scid))}
			vn = append(vn, scid...)
			vn = append(vn, byte(len(dcid)))
			vn = append(vn, dcid...)
			for _, v := range []uint32{1, 0x6b3343cf, 0xff00001d, 0x3a4a5a6a} {
				vn = binary.BigEndian.AppendUint32(vn, v)
			}
			_, _ = pc.WriteTo(vn, from)
		}
	}()
	return pc.LocalAddr().String()
}

func TestQUICProbeReadsVersions(t *testing.T) {
	a, err := quicProbe(context.Background(), fakeQUIC(t, true), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(a.Versions, ",") != "QUIC v1,QUIC v2,draft-29" {
		t.Fatalf("versions: %v", a.Versions)
	}
	if a.RTT <= 0 || a.Addr == "" {
		t.Fatalf("answer: %+v", a)
	}
}

func TestQUICProbeSilence(t *testing.T) {
	start := time.Now()
	_, err := quicProbe(context.Background(), fakeQUIC(t, false), 700*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "no QUIC answer") {
		t.Fatalf("err: %v", err)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("it must give up at its deadline")
	}
}

func TestQUICProbePacket(t *testing.T) {
	p := quicInitialProbe(make([]byte, 8), make([]byte, 8))
	if len(p) != 1200 || p[0]&0xc0 != 0xc0 || binary.BigEndian.Uint32(p[1:5]) != quicGrease {
		t.Fatalf("packet: len %d first %x", len(p), p[:5])
	}
	// an answer that does not echo our connection ids is someone else's
	vn := []byte{0x80, 0, 0, 0, 0, 1, 9, 1, 9, 0, 0, 0, 1}
	if _, ok := parseVersionNegotiation(vn, []byte{1}, []byte{2}); ok {
		t.Fatal("ids not ours")
	}
	if _, ok := parseVersionNegotiation([]byte{0x80, 0, 0}, nil, nil); ok {
		t.Fatal("short")
	}
}

func TestAltSvcH3(t *testing.T) {
	for _, c := range []struct {
		h    string
		adv  bool
		port string
	}{
		{`h3=":443"; ma=86400, h3-29=":443"`, true, "443"},
		{`h2=":443", h3=":8443"`, true, "8443"},
		{`h3="alt.example.com:4433"; ma=60`, true, "4433"},
		{`h2=":443"`, false, ""},
		{``, false, ""},
		{`clear`, false, ""},
	} {
		adv, port := altSvcH3(c.h)
		if adv != c.adv || port != c.port {
			t.Errorf("%q: got %v %q", c.h, adv, port)
		}
	}
}

func TestHTTP3Report(t *testing.T) {
	addr := fakeQUIC(t, true)
	host, port, _ := net.SplitHostPort(addr)
	r, fail := http3Report(context.Background(), "require", "", host, port, false)
	if fail != "" || r["answered"] != true || r["advertised"] != false {
		t.Fatalf("report: %v %q", r, fail)
	}
	r, fail = http3Report(context.Background(), "require", "", host, port, true)
	if fail != "" || r["note"] == nil {
		t.Fatalf("behind a proxy it is not tried and not failed: %v %q", r, fail)
	}
	if r, _ := http3Report(context.Background(), "", "", host, port, false); r != nil {
		t.Fatalf("off and not offered says nothing: %v", r)
	}
	if r, _ := http3Report(context.Background(), "", `h3=":443"`, host, port, false); r["advertised"] != true || r["answered"] != nil {
		t.Fatalf("off but offered says only that: %v", r)
	}
	silent := fakeQUIC(t, false)
	sh, sp, _ := net.SplitHostPort(silent)
	if _, fail := http3Report(context.Background(), "require", "", sh, sp, false); !strings.Contains(fail, "no HTTP/3 (QUIC) answer") {
		t.Fatalf("require fails on silence: %q", fail)
	}
}
