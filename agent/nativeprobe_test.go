package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"strings"
	"testing"
	"time"
)

func TestInetChecksumKnownAnswer(t *testing.T) {
	// RFC 1071 example: 00 01 f2 03 f4 f5 f6 f7 sums to 0xddf2, so the checksum is its complement
	got := inetChecksum([]byte{0x00, 0x01, 0xf2, 0x03, 0xf4, 0xf5, 0xf6, 0xf7})
	if got != ^uint16(0xddf2) {
		t.Fatalf("checksum %#04x", got)
	}
	// the same bytes split across slices (an odd split) give the same answer
	if split := inetChecksum([]byte{0x00, 0x01, 0xf2}, []byte{0x03, 0xf4, 0xf5, 0xf6, 0xf7}); split != got {
		t.Fatalf("split checksum %#04x != %#04x", split, got)
	}
	// a packet with its checksum filled in sums to zero
	b := echoRequest(make([]byte, 128), 7, 9, 56)
	if inetChecksum(b) != 0 {
		t.Fatal("echo request checksum does not verify")
	}
}

var (
	tSrc = [4]byte{10, 0, 0, 1}
	tDst = [4]byte{10, 9, 9, 9}
)

// quote wraps an inner IP packet in an ICMP error of the given type and code.
func quote(typ, code byte, inner []byte) []byte {
	m := make([]byte, 8+len(inner))
	m[0], m[1] = typ, code
	copy(m[8:], inner)
	return m
}

func TestBuildUDPAndMatch(t *testing.T) {
	p := buildUDP(make([]byte, 128), tSrc, tDst, 40001, 33434, 5, 0x0102)
	if p[8] != 5 || p[9] != 17 || binary.BigEndian.Uint16(p[4:]) != 0x0102 {
		t.Fatalf("header: %x", p[:20])
	}
	// the UDP checksum verifies against the pseudo header
	if inetChecksum(pseudoHeader(tSrc, tDst, 17, len(p)-20), p[20:]) != 0 {
		t.Fatal("udp checksum does not verify")
	}
	router := [4]byte{10, 0, 0, 254}
	id, at, ok := matchICMP(quote(11, 0, p[:28]), "udp", tSrc, tDst, 0, 40001, 33434, 0, router)
	if !ok || at || id != 0x0102 {
		t.Fatalf("time exceeded: id=%#x at=%v ok=%v", id, at, ok)
	}
	id, at, ok = matchICMP(quote(3, 3, p[:28]), "udp", tSrc, tDst, 0, 40001, 33434, 0, tDst)
	if !ok || !at || id != 0x0102 {
		t.Fatalf("port unreachable: id=%#x at=%v ok=%v", id, at, ok)
	}
	// another flow's packet (different source port) is not ours
	if _, _, ok := matchICMP(quote(11, 0, p[:28]), "udp", tSrc, tDst, 0, 40002, 33434, 0, router); ok {
		t.Fatal("matched a packet of another flow")
	}
	// nor is one to another destination
	if _, _, ok := matchICMP(quote(11, 0, p[:28]), "udp", tSrc, [4]byte{1, 1, 1, 1}, 0, 40001, 33434, 0, router); ok {
		t.Fatal("matched a packet to another destination")
	}
}

func TestBuildSYNAndMatch(t *testing.T) {
	const nonce = 0xbeef
	p := buildSYN(make([]byte, 128), tSrc, tDst, 40001, 443, 3, 0x0203, nonce)
	if len(p) != 60 || p[6]&0x40 == 0 || p[20+12]>>4 != 10 {
		t.Fatalf("a SYN with options and the don't-fragment flag: len %d, flags %#x, offset %d", len(p), p[6], p[20+12]>>4)
	}
	if inetChecksum(pseudoHeader(tSrc, tDst, 6, 40), p[20:]) != 0 {
		t.Fatal("tcp checksum does not verify")
	}
	router := [4]byte{10, 0, 0, 254}
	id, at, ok := matchICMP(quote(11, 0, p[:28]), "tcp", tSrc, tDst, 0, 40001, 443, nonce, router)
	if !ok || at || id != 0x0203 {
		t.Fatalf("time exceeded: id=%#x at=%v ok=%v", id, at, ok)
	}
	if _, _, ok := matchICMP(quote(11, 0, p[:28]), "tcp", tSrc, tDst, 0, 40001, 443, nonce+1, router); ok {
		t.Fatal("matched another flow's nonce")
	}
	// the destination's SYN-ACK and its reset both acknowledge sequence+1
	reply := make([]byte, 20)
	binary.BigEndian.PutUint16(reply[0:], 443)
	binary.BigEndian.PutUint16(reply[2:], 40001)
	binary.BigEndian.PutUint32(reply[8:], binary.BigEndian.Uint32(p[24:])+1)
	for _, flags := range []byte{0x12, 0x14} {
		reply[13] = flags
		id, ok := matchTCPReply(reply, 40001, 443, nonce)
		if !ok || id != 0x0203 {
			t.Fatalf("flags %#x: id=%#x ok=%v", flags, id, ok)
		}
	}
	reply[13] = 0x10 // a bare ACK is not an answer to a SYN
	if _, ok := matchTCPReply(reply, 40001, 443, nonce); ok {
		t.Fatal("a bare ack matched")
	}
}

func TestMatchEcho(t *testing.T) {
	m := echoRequest(make([]byte, 128), 77, 5, 56)
	m[0] = 0 // turn the request into a reply
	id, at, ok := matchICMP(m, "icmp", tSrc, tDst, 77, 0, 0, 0, tDst)
	if !ok || !at || id != 5 {
		t.Fatalf("echo reply: id=%d at=%v ok=%v", id, at, ok)
	}
	if _, _, ok := matchICMP(m, "icmp", tSrc, tDst, 78, 0, 0, 0, tDst); ok {
		t.Fatal("matched another flow's echo id")
	}
	// a router's error quoting our request
	req := echoRequest(make([]byte, 128), 77, 6, 56)
	inner := append(make([]byte, 20), req[:8]...)
	inner[0], inner[9] = 0x45, 1
	copy(inner[16:], tDst[:])
	id, at, ok = matchICMP(quote(11, 0, inner), "icmp", tSrc, tDst, 77, 0, 0, 0, [4]byte{10, 0, 0, 254})
	if !ok || at || id != 6 {
		t.Fatalf("router error: id=%d at=%v ok=%v", id, at, ok)
	}
}

func TestHopRowStatistics(t *testing.T) {
	ip := net.IPv4(10, 0, 0, 1)
	mk := func(ms float64) *probeRec {
		return &probeRec{answered: true, from: ip, tx: 1_000_000_000, rx: 1_000_000_000 + int64(ms*1e6)}
	}
	// replies of 10, 12, 11, 15 ms and one lost probe
	h := hopRow(3, []*probeRec{mk(10), mk(12), {}, mk(11), mk(15)})
	near := func(name string, got, want float64) {
		t.Helper()
		if math.Abs(got-want) > 1e-6 {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	near("loss", h.LossPct, 20)
	near("sent", float64(h.Sent), 5)
	near("last", h.LastMs, 15)
	near("best", h.BestMs, 10)
	near("worst", h.WorstMs, 15)
	near("avg", h.AvgMs, 12)
	near("stdev", h.StdevMs, math.Sqrt((4+0+1+9)/3.0)) // sample standard deviation of 10,12,11,15
	near("jitter", h.JitterMs, (2+1+4)/3.0)
	near("jitter max", h.JitterMaxMs, 4)
	if h.IP == nil || *h.IP != "10.0.0.1" {
		t.Fatalf("ip %v", h.IP)
	}
}

func TestHopRowSilent(t *testing.T) {
	h := hopRow(2, []*probeRec{{}, {}, {}})
	if h.IP != nil || h.LossPct != 100 || h.Sent != 3 || h.AvgMs != 0 {
		t.Fatalf("%+v", h)
	}
}

func TestRTTStampChoice(t *testing.T) {
	p := &probeRec{answered: true, tx: 100, rx: 1100, ktx: 150, krx: 1050}
	if d, ok := p.rtt(); !ok || d != 900 {
		t.Fatalf("kernel stamps for both ends: %v %v", d, ok)
	}
	p = &probeRec{answered: true, tx: 100, rx: 1100}
	if d, ok := p.rtt(); !ok || d != 1000 {
		t.Fatalf("user stamps: %v %v", d, ok)
	}
	p = &probeRec{answered: true, tx: 2000, rx: 1000} // clock went backwards: no figure rather than a negative one
	if _, ok := p.rtt(); ok {
		t.Fatal("negative round trip accepted")
	}
}

// fakeNet answers probes from a table: hop[ttl] is who answers a probe with that TTL (nil = silence). The destination is the last entry.
type fakeNet struct {
	hops    []net.IP
	dropped map[uint16]bool
	queue   []probeEvent
	sent    []int // ttls sent, in order
	clock   int64
}

func (f *fakeNet) send(ttl int, id uint16) (int64, error) {
	f.sent = append(f.sent, ttl)
	f.clock += 1_000_000
	at := ttl >= len(f.hops)
	idx := ttl - 1
	if at {
		idx = len(f.hops) - 1
	}
	if f.hops[idx] != nil && !f.dropped[id] {
		f.queue = append(f.queue, probeEvent{id: id, from: f.hops[idx], atTarget: at, echo: at, rxNs: f.clock + int64(ttl)*1_000_000})
	}
	return f.clock, nil
}

func (f *fakeNet) next(deadline time.Time) (probeEvent, bool, error) {
	if len(f.queue) > 0 {
		ev := f.queue[0]
		f.queue = f.queue[1:]
		return ev, true, nil
	}
	if d := time.Until(deadline); d > 0 {
		time.Sleep(d)
	}
	return probeEvent{}, false, nil
}
func (f *fakeNet) kernelStamps() bool { return false }
func (f *fakeNet) close()             {}

func quick(cycles int) traceOpts {
	return traceOpts{cycles: cycles, maxTTL: 30, interval: 5 * time.Millisecond, timeout: 20 * time.Millisecond}
}

func TestTraceStopsAtDestination(t *testing.T) {
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 0, 0, 1), net.IPv4(10, 0, 0, 2), net.IPv4(10, 9, 9, 9)}}
	hops, err := traceNative(context.Background(), f, net.IPv4(10, 9, 9, 9), quick(4))
	if err != nil {
		t.Fatal(err)
	}
	if len(hops) != 3 {
		t.Fatalf("got %d hops: %+v", len(hops), hops)
	}
	for i, h := range hops {
		if h.Hop != i+1 || h.Sent != 4 || h.LossPct != 0 || h.IP == nil {
			t.Fatalf("hop %d: %+v", i+1, h)
		}
	}
	if *hops[2].IP != "10.9.9.9" {
		t.Fatalf("destination %v", *hops[2].IP)
	}
	// the first round goes one hop at a time and stops once the destination answers, so nothing is sent for hops beyond it
	if want := 3 + 3*3; len(f.sent) != want {
		t.Fatalf("sent %d probes, want %d", len(f.sent), want)
	}
}

// fakeDestNet is a fakeNet that can also probe the destination from a port of its own, and counts those probes.
type fakeDestNet struct {
	*fakeNet
	toDest int
}

func (f *fakeDestNet) sendToDest(ttl int, id uint16) (int64, error) {
	f.toDest++
	return f.fakeNet.send(ttl, id)
}

// After the first round the destination's own hop is probed through sendToDest, and the routers before it are not.
func TestTraceProbesDestinationFromItsOwnPort(t *testing.T) {
	f := &fakeDestNet{fakeNet: &fakeNet{hops: []net.IP{net.IPv4(10, 0, 0, 1), net.IPv4(10, 0, 0, 2), net.IPv4(10, 9, 9, 9)}}}
	hops, err := traceNative(context.Background(), f, net.IPv4(10, 9, 9, 9), quick(5))
	if err != nil {
		t.Fatal(err)
	}
	if f.toDest != 4 || len(hops) != 3 || hops[2].Sent != 5 || hops[2].LossPct != 0 {
		t.Fatalf("toDest %d, hops %+v", f.toDest, hops)
	}
}

func TestTraceMarksLossAndSilentHop(t *testing.T) {
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 0, 0, 1), nil, net.IPv4(10, 9, 9, 9)}}
	hops, err := traceNative(context.Background(), f, net.IPv4(10, 9, 9, 9), quick(3))
	if err != nil {
		t.Fatal(err)
	}
	if len(hops) != 3 || hops[1].IP != nil || hops[1].LossPct != 100 || hops[2].IP == nil {
		t.Fatalf("%+v", hops)
	}
}

func TestTraceDestinationNeverAnswers(t *testing.T) {
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 0, 0, 1), net.IPv4(10, 0, 0, 2), nil}}
	// every hop from 3 on is silent: the table ends one silent hop after the last router that answered
	hops, err := traceNative(context.Background(), f, net.IPv4(10, 9, 9, 9), quick(2))
	if err != nil {
		t.Fatal(err)
	}
	if len(hops) != 3 || hops[2].IP != nil || hops[2].LossPct != 100 {
		t.Fatalf("%+v", hops)
	}
}

func TestTraceStopsWhenCancelled(t *testing.T) {
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 9, 9, 9)}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := traceNative(ctx, f, net.IPv4(10, 9, 9, 9), quick(3)); err == nil {
		t.Fatal("expected the cancellation")
	}
}

func TestTraceRejectsBadSettings(t *testing.T) {
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 9, 9, 9)}}
	for _, o := range []traceOpts{{cycles: 0, maxTTL: 30}, {cycles: 1, maxTTL: 0}, {cycles: 1, maxTTL: 64}} {
		if _, err := traceNative(context.Background(), f, net.IPv4(10, 9, 9, 9), o); err == nil {
			t.Errorf("%+v accepted", o)
		}
	}
}

func TestEngineSelection(t *testing.T) {
	t.Setenv("TRACE_ENGINE", "")
	if traceEngineSetting() != "auto" {
		t.Fatal("default is auto")
	}
	for in, want := range map[string]string{"mtr": "mtr", "MTR": "mtr", "native": "native", "bogus": "auto"} {
		t.Setenv("TRACE_ENGINE", in)
		if got := traceEngineSetting(); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
	if r := nativeUnsupported("tcp", 10, "10.9.9.9", true); r == "" {
		t.Error("a host-namespace trace must go to mtr")
	}
	if r := nativeUnsupported("sctp", 10, "10.9.9.9", false); r == "" {
		t.Error("sctp must go to mtr")
	}
	if r := nativeUnsupported("icmp", maxNativeCycles+1, "10.9.9.9", false); r == "" {
		t.Error("too many cycles must go to mtr")
	}
	if r := nativeUnsupported("icmp", 10, "::1", false); r == "" {
		t.Error("an IPv6 target must go to mtr")
	}
}

func TestNativeTraceOpts(t *testing.T) {
	t.Setenv("TRACE_INTERVAL_MS", "")
	o := nativeTraceOpts(context.Background(), 10)
	if o.interval != time.Second || o.maxTTL != 30 {
		t.Fatalf("defaults: %+v", o)
	}
	t.Setenv("TRACE_INTERVAL_MS", "250")
	if o := nativeTraceOpts(withMaxTTL(context.Background(), 8), 10); o.interval != 250*time.Millisecond || o.maxTTL != 8 {
		t.Fatalf("%+v", o)
	}
	t.Setenv("TRACE_INTERVAL_MS", "1") // too fast to be polite: ignored
	if o := nativeTraceOpts(context.Background(), 10); o.interval != time.Second {
		t.Fatalf("%+v", o)
	}
}

func TestPingNativeFigures(t *testing.T) {
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 9, 9, 9)}, dropped: map[uint16]bool{3: true}}
	st, err := pingNative(context.Background(), f, 5, 5*time.Millisecond, 20*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	if st.Sent != 5 || st.Received != 4 || st.LossPct != 20 || !st.HasJitter {
		t.Fatalf("%+v", st)
	}
	// every reply in the fake takes the same time, so there is no spread
	if st.MinMs <= 0 || st.MaxMs < st.MinMs || st.SD > 1e-6 || st.JitterMs > 1e-6 {
		t.Fatalf("%+v", st)
	}
}

func TestPingNativeIgnoresErrorsAndNoReplies(t *testing.T) {
	// an error from the destination (not an echo reply) is not a reply
	f := &fakeNet{hops: []net.IP{net.IPv4(10, 9, 9, 9)}}
	g := &errNet{fakeNet: f}
	st, err := pingNative(context.Background(), g, 2, 5*time.Millisecond, 20*time.Millisecond)
	if err != nil || st.Received != 0 || st.LossPct != 100 || st.HasJitter {
		t.Fatalf("%+v %v", st, err)
	}
	if _, err := pingNative(context.Background(), f, 0, time.Millisecond, time.Millisecond); err == nil {
		t.Fatal("a ping count of zero was accepted")
	}
}

// errNet turns every echo reply of the fake into an error from the destination.
type errNet struct{ *fakeNet }

func (e *errNet) next(d time.Time) (probeEvent, bool, error) {
	ev, ok, err := e.fakeNet.next(d)
	ev.echo = false
	return ev, ok, err
}

func TestRTTEdgeCases(t *testing.T) {
	cases := []struct {
		name string
		p    probeRec
		want time.Duration
		ok   bool
	}{
		{"an instant reply is a zero, not a missing figure", probeRec{answered: true, tx: 500, rx: 500}, 0, true},
		{"no send stamp", probeRec{answered: true, rx: 500}, 0, false},
		{"no receive stamp", probeRec{answered: true, tx: 500}, 0, false},
		{"not answered", probeRec{tx: 100, rx: 900}, 0, false},
		{"kernel send stamp with a user receive stamp", probeRec{answered: true, tx: 100, ktx: 200, rx: 900}, 700, true},
		{"user send stamp with a kernel receive stamp", probeRec{answered: true, tx: 100, rx: 900, krx: 800}, 700, true},
		{"kernel stamps that run backwards", probeRec{answered: true, tx: 100, rx: 900, ktx: 800, krx: 700}, 0, false},
	}
	for _, c := range cases {
		d, ok := c.p.rtt()
		if d != c.want || ok != c.ok {
			t.Errorf("%s: %v, %v; want %v, %v", c.name, d, ok, c.want, c.ok)
		}
	}
}

func TestProbeIDsAreUniquePerRoundAndHop(t *testing.T) {
	if probeID(0, 5) != 5 || probeID(1, 5) != 69 || probeID(3, 63) != 255 {
		t.Fatalf("ids %d %d %d", probeID(0, 5), probeID(1, 5), probeID(3, 63))
	}
	seen := map[uint16][2]int{}
	for round := 0; round < maxNativeCycles; round++ {
		for ttl := 1; ttl < probeIDStride; ttl++ {
			id := probeID(round, ttl)
			if prev, dup := seen[id]; dup {
				t.Fatalf("round %d ttl %d has the id of round %d ttl %d", round, ttl, prev[0], prev[1])
			}
			seen[id] = [2]int{round, ttl}
			if int(id)/probeIDStride != round || int(id)%probeIDStride != ttl {
				t.Fatalf("id %d does not give back round %d ttl %d", id, round, ttl)
			}
		}
	}
}

func TestHopRowWithOneOrTwoReplies(t *testing.T) {
	ip := net.IPv4(10, 0, 0, 1)
	mk := func(ms float64) *probeRec {
		return &probeRec{answered: true, from: ip, tx: 1, rx: 1 + int64(ms*1e6)}
	}
	one := hopRow(1, []*probeRec{mk(7)})
	if one.AvgMs != 7 || one.BestMs != 7 || one.WorstMs != 7 || one.LastMs != 7 {
		t.Errorf("one reply: %+v", one)
	}
	// a spread cannot be measured from one sample: zero, not NaN (NaN would not even be valid JSON)
	if one.StdevMs != 0 || one.JitterMs != 0 || one.JitterMaxMs != 0 || math.IsNaN(one.StdevMs) {
		t.Errorf("one reply has a spread: %+v", one)
	}
	two := hopRow(1, []*probeRec{mk(10), mk(20)})
	if math.Abs(two.StdevMs-math.Sqrt(50)) > 1e-9 || two.JitterMs != 10 || two.JitterMaxMs != 10 {
		t.Errorf("two replies: %+v", two)
	}
	// the jitter is the change between consecutive replies in the order they were sent, not the spread
	zigzag := hopRow(1, []*probeRec{mk(10), mk(30), mk(10), mk(30)})
	if zigzag.JitterMs != 20 || zigzag.JitterMaxMs != 20 {
		t.Errorf("zigzag: %+v", zigzag)
	}
	ordered := hopRow(1, []*probeRec{mk(10), mk(10), mk(30), mk(30)})
	if math.Abs(ordered.JitterMs-20.0/3) > 1e-9 || ordered.JitterMaxMs != 20 {
		t.Errorf("same replies in another order: %+v", ordered)
	}
}

func TestHopRowEmptyAndUnmeasurable(t *testing.T) {
	if h := hopRow(4, nil); h.Hop != 4 || h.Sent != 0 || h.LossPct != 0 || h.IP != nil {
		t.Errorf("nothing sent: %+v", h)
	}
	// answered, but with stamps that make no sense: it still counts as an answer and names the router, with no figures
	h := hopRow(2, []*probeRec{{answered: true, from: net.IPv4(10, 0, 0, 7), tx: 900, rx: 100}, {}})
	if h.LossPct != 50 || h.IP == nil || *h.IP != "10.0.0.7" || h.AvgMs != 0 || h.BestMs != 0 || math.IsInf(h.BestMs, 0) {
		t.Errorf("%+v", h)
	}
}

func TestHopRowNamesTheRouterThatAnsweredMost(t *testing.T) {
	a, b := net.IPv4(10, 0, 0, 1), net.IPv4(10, 0, 0, 2)
	r := func(ip net.IP) *probeRec { return &probeRec{answered: true, from: ip, tx: 1, rx: 2} }
	name := func(rs ...*probeRec) string {
		t.Helper()
		h := hopRow(1, rs)
		if h.IP == nil {
			t.Fatal("no router named")
		}
		return *h.IP
	}
	if got := name(r(b), r(b), r(a)); got != "10.0.0.2" {
		t.Errorf("two against one: %s", got)
	}
	if got := name(r(a), r(b), r(b)); got != "10.0.0.2" {
		t.Errorf("the order does not decide: %s", got)
	}
	for _, rs := range [][]*probeRec{{r(a), r(b)}, {r(b), r(a)}} {
		if got := name(rs...); got != "10.0.0.1" {
			t.Errorf("a tie goes to the lower address, whatever the order: %s", got)
		}
	}
}

func TestBuildHopsStopsAfterTheFirstSilentHopPastTheLastAnswer(t *testing.T) {
	recs := func(answered ...int) map[uint16]*probeRec {
		m := map[uint16]*probeRec{}
		for ttl := 1; ttl <= 8; ttl++ {
			r := &probeRec{ttl: ttl, tx: 1}
			for _, a := range answered {
				if a == ttl {
					r.answered, r.from, r.rx = true, net.IPv4(10, 0, 0, byte(ttl)), 2
				}
			}
			m[probeID(0, ttl)] = r
		}
		return m
	}
	dst := net.IPv4(10, 9, 9, 9)
	cases := []struct {
		name     string
		answered []int
		reach    int
		rows     int
	}{
		{"answers up to hop 2 of 6: one silent row shows where it stops", []int{1, 2}, 6, 3},
		{"every hop answered up to the destination", []int{1, 2, 3, 4, 5, 6}, 6, 6},
		{"a silent stretch in the middle stays in the table", []int{4}, 6, 5},
		{"nothing answered at all still shows the first hop", nil, 6, 1},
		{"answers beyond the destination's hop are not shown", []int{1, 2, 3, 7}, 3, 3},
	}
	for _, c := range cases {
		hops := buildHops(recs(c.answered...), c.reach, 1, dst)
		if len(hops) != c.rows {
			t.Errorf("%s: %d rows, want %d", c.name, len(hops), c.rows)
			continue
		}
		for i, h := range hops {
			if h.Hop != i+1 {
				t.Errorf("%s: row %d is hop %d", c.name, i, h.Hop)
			}
		}
	}
	// a probe sent for a hop past the destination is dropped, not folded into the table
	m := recs(1, 2, 3)
	if last := buildHops(m, 3, 1, dst); last[2].Sent != 1 {
		t.Errorf("hop 3 sent %d", last[2].Sent)
	}
}

// scriptNet answers each probe with events a test decides, so the order and shape of what a transport reports can be made awkward.
type scriptNet struct {
	clock  int64
	script func(ttl int, id uint16, clock int64) []probeEvent
	queue  []probeEvent
	kernel bool
}

func (s *scriptNet) send(ttl int, id uint16) (int64, error) {
	s.clock += 10_000_000
	s.queue = append(s.queue, s.script(ttl, id, s.clock)...)
	return s.clock, nil
}
func (s *scriptNet) next(deadline time.Time) (probeEvent, bool, error) {
	if len(s.queue) > 0 {
		ev := s.queue[0]
		s.queue = s.queue[1:]
		return ev, true, nil
	}
	if d := time.Until(deadline); d > 0 {
		time.Sleep(min(d, 2*time.Millisecond))
	}
	return probeEvent{}, false, nil
}
func (s *scriptNet) kernelStamps() bool { return s.kernel }
func (s *scriptNet) close()             {}

func TestTraceUsesTheFirstKernelSendStampAndTheFirstAnswer(t *testing.T) {
	routerA, routerB := net.IPv4(10, 9, 9, 9), net.IPv4(10, 0, 0, 66)
	s := &scriptNet{kernel: true, script: func(ttl int, id uint16, clock int64) []probeEvent {
		return []probeEvent{
			{id: 9999, txNs: clock + 1},                // a stamp for a probe nobody sent
			{id: id, txNs: 0},                          // a stamp that says nothing
			{id: id, txNs: clock + 500_000},            // the kernel's send time: this one counts
			{id: id, txNs: clock + 9_999_999},          // a second stamp does not replace it
			{id: 9999, rxNs: clock + 1, from: routerB}, // an answer to a probe nobody sent
			{id: id, from: routerA, atTarget: true, rxNs: clock + 3_500_000},
			{id: id, from: routerB, atTarget: true, rxNs: clock + 8_000_000}, // a late duplicate from somebody else
		}
	}}
	hops, err := traceNative(context.Background(), s, routerA, quick(2))
	if err != nil {
		t.Fatal(err)
	}
	if len(hops) != 1 || hops[0].Sent != 2 || hops[0].LossPct != 0 {
		t.Fatalf("%+v", hops)
	}
	if hops[0].IP == nil || *hops[0].IP != "10.9.9.9" {
		t.Errorf("the first answer names the router, not the duplicate: %v", hops[0].IP)
	}
	// 3.5 ms after the clock, minus 0.5 ms for the kernel's own send time
	if math.Abs(hops[0].AvgMs-3.0) > 1e-9 {
		t.Errorf("round trip %v ms, want 3 (the kernel's first send stamp)", hops[0].AvgMs)
	}
}

type failingNet struct {
	*fakeNet
	failTTL int // 0 = every probe fails
}

func (f *failingNet) send(ttl int, id uint16) (int64, error) {
	if f.failTTL == 0 || ttl == f.failTTL {
		return 0, errors.New("network is unreachable")
	}
	return f.fakeNet.send(ttl, id)
}

func TestTraceWhenSendingFails(t *testing.T) {
	dst := net.IPv4(10, 9, 9, 9)
	all := &failingNet{fakeNet: &fakeNet{hops: []net.IP{dst}}}
	_, err := traceNative(context.Background(), all, dst, quick(2))
	if err == nil || !strings.Contains(err.Error(), "could not send probes") || !strings.Contains(err.Error(), "network is unreachable") {
		t.Fatalf("every probe failed: %v", err)
	}
	// one hop that cannot be probed does not end the trace
	some := &failingNet{failTTL: 2, fakeNet: &fakeNet{hops: []net.IP{net.IPv4(10, 0, 0, 1), net.IPv4(10, 0, 0, 2), dst}}}
	hops, err := traceNative(context.Background(), some, dst, quick(2))
	if err != nil || len(hops) != 3 || hops[0].IP == nil || hops[2].IP == nil || hops[1].Sent != 0 {
		t.Fatalf("hops %+v, err %v", hops, err)
	}
}

func TestTraceSettingsJustInsideTheLimits(t *testing.T) {
	dst := net.IPv4(10, 9, 9, 9)
	for _, o := range []traceOpts{{cycles: 1, maxTTL: 1}, {cycles: 1, maxTTL: probeIDStride - 1}} {
		o.interval, o.timeout = time.Millisecond, 5*time.Millisecond
		if _, err := traceNative(context.Background(), &fakeNet{hops: []net.IP{dst}}, dst, o); err != nil {
			t.Errorf("%+v refused: %v", o, err)
		}
	}
}

func TestNativeLimitOnProbesPerHop(t *testing.T) {
	over := nativeUnsupported("tcp", maxNativeCycles+1, "10.9.9.9", false)
	if !strings.Contains(over, fmt.Sprintf("more than %d probes per hop", maxNativeCycles)) {
		t.Errorf("one over the limit: %q", over)
	}
	if at := nativeUnsupported("tcp", maxNativeCycles, "10.9.9.9", false); strings.Contains(at, "probes per hop") {
		t.Errorf("exactly the limit is allowed: %q", at)
	}
	if got := nativeUnsupported("SCTP", 1, "10.9.9.9", false); !strings.Contains(got, "SCTP") {
		t.Errorf("sctp: %q", got)
	}
	if got := nativeUnsupported("tcp", 1, "10.9.9.9", true); !strings.Contains(got, "host's network namespace") {
		t.Errorf("host namespace: %q", got)
	}
}

// While the distance to the destination is unknown, the furthest hop is not the destination: the first round probes it like any other.
func TestTraceDoesNotProbeTheFurthestHopFromTheDestinationsPortInTheFirstRound(t *testing.T) {
	f := &fakeDestNet{fakeNet: &fakeNet{hops: []net.IP{net.IPv4(10, 0, 0, 1), nil}}}
	o := quick(3)
	o.maxTTL = 6
	if _, err := traceNative(context.Background(), f, net.IPv4(10, 9, 9, 9), o); err != nil {
		t.Fatal(err)
	}
	if f.toDest != 2 {
		t.Errorf("%d probes of the last hop used the destination's port, want 2 (one in each later round)", f.toDest)
	}
}
