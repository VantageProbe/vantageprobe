package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"strings"
	"testing"
	"time"
)

type fakeRR struct {
	name  string
	typ   uint16
	rdata []byte
}

func nameBytes(s string) []byte      { b, _ := packName(s); return b }
func aRR(name, ip string) fakeRR     { return fakeRR{name, dnsA, net.ParseIP(ip).To4()} }
func nsRR(name, host string) fakeRR  { return fakeRR{name, dnsNS, nameBytes(host)} }
func cnameRR(name, to string) fakeRR { return fakeRR{name, dnsCNAME, nameBytes(to)} }
func soaRR(name string, serial uint32) fakeRR {
	r := append(nameBytes("ns."+name), nameBytes("admin."+name)...)
	r = binary.BigEndian.AppendUint32(r, serial)
	return fakeRR{name, dnsSOA, append(r, make([]byte, 16)...)}
}
func rrsigRR(name string, covered uint16, expires time.Time, signer string) fakeRR {
	r := []byte{byte(covered >> 8), byte(covered), 13, 2}
	r = binary.BigEndian.AppendUint32(r, 3600)
	r = binary.BigEndian.AppendUint32(r, uint32(expires.Unix()))
	r = binary.BigEndian.AppendUint32(r, uint32(expires.Add(-30*24*time.Hour).Unix()))
	r = binary.BigEndian.AppendUint16(r, 4242)
	r = append(r, nameBytes(signer)...)
	return fakeRR{name, dnsRRSIG, append(r, make([]byte, 64)...)}
}

func encodeRRs(rrs []fakeRR) []byte {
	var out []byte
	for _, r := range rrs {
		out = append(out, nameBytes(r.name)...)
		out = binary.BigEndian.AppendUint16(out, r.typ)
		out = binary.BigEndian.AppendUint16(out, 1)
		out = binary.BigEndian.AppendUint32(out, 300)
		out = binary.BigEndian.AppendUint16(out, uint16(len(r.rdata)))
		out = append(out, r.rdata...)
	}
	return out
}

type reply struct {
	flags      uint16
	rcode      int
	an, ns, ar []fakeRR
	drop       bool
}

// fakeDNS answers UDP queries on ip:port by calling h(qname, qtype). It records every query it saw.
func fakeDNS(t *testing.T, ip, port string, h func(q string, qt uint16) reply) *[]string {
	pc, err := net.ListenPacket("udp", net.JoinHostPort(ip, port))
	if err != nil {
		t.Skipf("cannot bind %s: %v", ip, err)
	}
	t.Cleanup(func() { pc.Close() })
	seen := &[]string{}
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			q := buf[:n]
			name, off, _ := readName(q, 12)
			qt := binary.BigEndian.Uint16(q[off:])
			*seen = append(*seen, strings.ToLower(name)+" "+qtypeName(qt))
			r := h(strings.ToLower(name), qt)
			if r.drop {
				continue
			}
			hdr := make([]byte, 12)
			copy(hdr, q[:2])
			binary.BigEndian.PutUint16(hdr[2:], flagQR|r.flags|uint16(r.rcode))
			binary.BigEndian.PutUint16(hdr[4:], 1)
			binary.BigEndian.PutUint16(hdr[6:], uint16(len(r.an)))
			binary.BigEndian.PutUint16(hdr[8:], uint16(len(r.ns)))
			binary.BigEndian.PutUint16(hdr[10:], uint16(len(r.ar)))
			resp := append(hdr, q[12:off+4]...)
			resp = append(resp, encodeRRs(r.an)...)
			resp = append(resp, encodeRRs(r.ns)...)
			resp = append(resp, encodeRRs(r.ar)...)
			pc.WriteTo(resp, from)
		}
	}()
	return seen
}

func TestDNSWireRoundTrip(t *testing.T) {
	q, id, err := buildQueryClass("www.Example.com", dnsAAAA, 1, flagRD, true)
	if err != nil || len(q) < 30 || binary.BigEndian.Uint16(q) != id || q[len(q)-4] != 0x80 {
		t.Fatalf("%x %v", q, err)
	}
	if _, _, err := buildQueryClass(strings.Repeat("a", 70)+".com", dnsA, 1, 0, false); err == nil {
		t.Fatal("an over-long label must be refused")
	}
	// compression: a pointer back to the question name
	msg := append([]byte{0, 1, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0}, nameBytes("a.example.com")...)
	msg = append(msg, 0, 1, 0, 1, 0xC0, 12, 0, 1, 0, 1, 0, 0, 1, 44, 0, 4, 192, 0, 2, 7)
	m, err := parseDNS(msg, 1)
	if err != nil || len(m.An) != 1 || m.An[0].Name != "a.example.com." || m.An[0].Text != "192.0.2.7" {
		t.Fatalf("%+v %v", m, err)
	}
	if _, err := parseDNS(msg[:20], 1); err == nil {
		t.Fatal("a truncated reply must be an error")
	}
	if _, err := parseDNS(msg, 9); err == nil {
		t.Fatal("a reply to another query must be refused")
	}
}

// root (127.0.0.2) -> com (127.0.0.3) -> example.com served by two name servers (127.0.0.4 and
// 127.0.0.5)
func chain(t *testing.T, ns2Answer string, ns2Serial uint32, ns2Drop bool) (roots []string, port string, seen map[string]*[]string) {
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	port = strings.Split(l.LocalAddr().String(), ":")[1]
	l.Close()
	seen = map[string]*[]string{}
	seen["root"] = fakeDNS(t, "127.0.0.2", port, func(q string, qt uint16) reply {
		return reply{ns: []fakeRR{nsRR("com.", "a.gtld.test.")}, ar: []fakeRR{aRR("a.gtld.test.", "127.0.0.3")}}
	})
	seen["tld"] = fakeDNS(t, "127.0.0.3", port, func(q string, qt uint16) reply {
		return reply{ns: []fakeRR{nsRR("example.com.", "ns1.example.com."), nsRR("example.com.", "ns2.example.com.")}, ar: []fakeRR{aRR("ns1.example.com.", "127.0.0.4"), aRR("ns2.example.com.", "127.0.0.5")}}
	})
	auth := func(ans string, serial uint32, drop bool) func(string, uint16) reply {
		return func(q string, qt uint16) reply {
			if drop {
				return reply{drop: true}
			}
			switch {
			case qt == dnsSOA:
				return reply{flags: flagAA, an: []fakeRR{soaRR("example.com.", serial)}}
			case q == "www.example.com." && qt == dnsA:
				return reply{flags: flagAA, an: []fakeRR{aRR(q, ans)}}
			case q == "alias.example.com." && qt == dnsA:
				return reply{flags: flagAA, an: []fakeRR{cnameRR(q, "www.example.com.")}}
			case q == "missing.example.com.":
				return reply{flags: flagAA, rcode: 3, ns: []fakeRR{soaRR("example.com.", serial)}}
			}
			return reply{flags: flagAA, ns: []fakeRR{soaRR("example.com.", serial)}}
		}
	}
	seen["ns1"] = fakeDNS(t, "127.0.0.4", port, auth("192.0.2.10", 100, false))
	seen["ns2"] = fakeDNS(t, "127.0.0.5", port, auth(ns2Answer, ns2Serial, ns2Drop))
	return []string{"127.0.0.2"}, port, seen
}

func traceCheck(target string, roots []string, port string, extra map[string]any) Check {
	cfg := map[string]any{"trace": true, "trace_roots": strings.Join(roots, ","), "trace_port": port}
	for k, v := range extra {
		cfg[k] = v
	}
	return Check{Target: target, Config: cfg}
}

func TestDNSTraceFollowsDelegationsAndComparesServers(t *testing.T) {
	roots, port, _ := chain(t, "192.0.2.10", 100, false)
	o := runDNS(ctx5(t), traceCheck("www.example.com", roots, port, map[string]any{"expect": "192.0.2.10"}))
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	d := decode(t, o)
	hops := d["path"].([]any)
	if len(hops) != 3 || !strings.Contains(hops[0].(map[string]any)["result"].(string), "delegates com to 1") || !strings.Contains(hops[1].(map[string]any)["result"].(string), "delegates example.com to 2") || !strings.Contains(hops[2].(map[string]any)["result"].(string), "answer: 192.0.2.10") {
		t.Fatalf("%v", hops)
	}
	if ns := d["name_servers"].([]any); len(ns) != 2 || d["zone"] != "example.com" {
		t.Fatalf("%v", d)
	}
	// an alias is followed from the top
	if o = runDNS(ctx5(t), traceCheck("alias.example.com", roots, port, nil)); o.Result.Status != "passed" || !strings.Contains(string(o.Result.Data), "alias to www.example.com.") {
		t.Fatalf("%+v %s", o.Result, o.Result.Data)
	}
	if o = runDNS(ctx5(t), traceCheck("www.example.com", roots, port, map[string]any{"expect": "203.0.113.1"})); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "no answer contains") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestDNSTraceCatchesDisagreementLagAndOutage(t *testing.T) {
	roots, port, _ := chain(t, "192.0.2.99", 99, false) // ns2 serves a different address and an older serial
	o := runDNS(ctx5(t), traceCheck("www.example.com", roots, port, nil))
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "ns2.example.com answers differently (192.0.2.99)") || !strings.Contains(o.Result.Error, "different zone serials") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestDNSTraceOneServerDownAndNXDOMAIN(t *testing.T) {
	roots, port, _ := chain(t, "192.0.2.10", 100, true)
	short, cancel := context.WithTimeout(ctx5(t), 20*time.Second)
	defer cancel()
	o := runDNS(short, traceCheck("www.example.com", roots, port, nil))
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "ns2.example.com did not answer") {
		t.Fatalf("a silent authoritative server must be named: %+v", o.Result)
	}
	roots, port, _ = chain(t, "192.0.2.10", 100, false)
	o = runDNS(ctx5(t), traceCheck("missing.example.com", roots, port, nil))
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "NXDOMAIN") {
		t.Fatalf("%+v", o.Result)
	}
	o = runDNS(ctx5(t), traceCheck("nothing-here.example.com", roots, port, nil))
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "has no A record") {
		t.Fatalf("an empty answer from the zone is a failure: %+v", o.Result)
	}
}

func TestDNSSECChecks(t *testing.T) {
	port := func(h func(string, uint16) reply) string {
		l, _ := net.ListenPacket("udp", "127.0.0.1:0")
		p := strings.Split(l.LocalAddr().String(), ":")[1]
		l.Close()
		fakeDNS(t, "127.0.0.1", p, h)
		return "127.0.0.1:" + p
	}
	signed := func(days int, ad bool) string {
		return port(func(q string, qt uint16) reply {
			fl := flagRA
			if ad {
				fl |= flagAD
			}
			if qt == dnsDS {
				return reply{flags: uint16(fl), an: []fakeRR{{q, dnsDS, []byte{0x10, 0x92, 13, 2, 0, 0}}}}
			}
			return reply{flags: uint16(fl), an: []fakeRR{aRR(q, "192.0.2.1"), rrsigRR(q, dnsA, time.Now().Add(time.Duration(days)*24*time.Hour), "example.com.")}}
		})
	}
	cfg := func(server string, extra map[string]any) Check {
		m := map[string]any{"dnssec": true, "server": server, "verify_chain": false}
		for k, v := range extra {
			m[k] = v
		}
		return Check{Target: "www.example.com", Config: m}
	}
	o := runDNS(ctx5(t), cfg(signed(30, true), nil))
	d := decode(t, o)
	if o.Result.Status != "passed" || d["signed"] != true || d["validated"] != true || d["signer"] != "example.com" || d["ds_in_parent"] != true || d["days_left"].(float64) < 29 {
		t.Fatalf("%+v %v", o.Result, d)
	}
	if o = runDNS(ctx5(t), cfg(signed(3, true), nil)); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "expire in") {
		t.Fatalf("signatures about to expire: %+v", o.Result)
	}
	if o = runDNS(ctx5(t), cfg(signed(-2, true), nil)); !strings.Contains(o.Result.Error, "expired 2 days ago") && !strings.Contains(o.Result.Error, "expired 1 days ago") {
		t.Fatalf("expired signatures: %+v", o.Result)
	}
	if o = runDNS(ctx5(t), cfg(signed(30, false), nil)); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "did not validate") {
		t.Fatalf("signed but unvalidated: %+v", o.Result)
	}
	unsigned := port(func(q string, qt uint16) reply { return reply{flags: flagRA, an: []fakeRR{aRR(q, "192.0.2.1")}} })
	if o = runDNS(ctx5(t), cfg(unsigned, nil)); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "not signed") {
		t.Fatalf("%+v", o.Result)
	}
	if o = runDNS(ctx5(t), cfg(unsigned, map[string]any{"expect_signed": false})); o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	bogus := port(func(q string, qt uint16) reply { // SERVFAIL unless checking is disabled: what a broken chain looks like
		return reply{flags: flagRA, rcode: 2}
	})
	bogusCD := port(func(q string, qt uint16) reply { return reply{flags: flagRA, rcode: 2} })
	_ = bogusCD
	if o = runDNS(ctx5(t), cfg(bogus, nil)); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "SERVFAIL") {
		t.Fatalf("%+v", o.Result)
	}
}

// Against a real signed zone served by BIND: DNSSEC_TEST_SERVER=127.0.0.1:5300
// DNSSEC_TEST_NAME=www.signed.test
func TestDNSAgainstRealBind(t *testing.T) {
	server, name := os.Getenv("DNSSEC_TEST_SERVER"), os.Getenv("DNSSEC_TEST_NAME")
	if server == "" {
		t.Skip("set DNSSEC_TEST_SERVER and DNSSEC_TEST_NAME to test against a real signed zone")
	}
	o := runDNS(ctx5(t), Check{Target: name, Config: map[string]any{"dnssec": true, "server": server, "require_validation": false, "verify_chain": false}})
	t.Logf("%s %s %s", o.Result.Status, o.Result.Error, o.Result.Data)
	d := decode(t, o)
	if d["signed"] != true || d["answers"] == nil || d["signer"] == nil {
		t.Fatalf("a real signed answer should be recognised: %v", d)
	}
	roots, port := os.Getenv("DNS_TRACE_ROOT"), os.Getenv("DNS_TRACE_PORT")
	if roots != "" {
		o = runDNS(ctx5(t), Check{Target: name, Config: map[string]any{"trace": true, "trace_roots": roots, "trace_port": port}})
		t.Logf("trace %s %s %s", o.Result.Status, o.Result.Error, o.Result.Data)
	}
}

func TestDNSTraceRejectsAnAnswerWithoutTheAuthoritativeFlag(t *testing.T) {
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	port := strings.Split(l.LocalAddr().String(), ":")[1]
	l.Close()
	fakeDNS(t, "127.0.0.2", port, func(q string, qt uint16) reply {
		return reply{an: []fakeRR{aRR(q, "192.0.2.9")}} // answers, but never says it owns the zone
	})
	out := runDNSTrace(t.Context(), traceCheck("www.example.com", []string{"127.0.0.2"}, port, nil))
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "without the authoritative flag") {
		t.Fatalf("status %s, error %q", out.Result.Status, out.Result.Error)
	}
}

func TestDNSTraceCountsItsQueries(t *testing.T) {
	roots, port, _ := chain(t, "192.0.2.10", 100, false)
	out := runDNSTrace(t.Context(), traceCheck("www.example.com", roots, port, nil))
	var d struct {
		Queries       int    `json:"queries"`
		FailedQueries int    `json:"failed_queries"`
		FinalServer   string `json:"final_server"`
	}
	_ = json.Unmarshal(out.Result.Data, &d)
	if d.Queries != 3 || d.FailedQueries != 0 || !strings.HasPrefix(d.FinalServer, "127.0.0.4:") && !strings.HasPrefix(d.FinalServer, "127.0.0.5:") {
		t.Fatalf("%+v", d)
	}
}

func TestReverseName(t *testing.T) {
	if got := reverseName("192.0.2.10"); got != "10.2.0.192.in-addr.arpa" {
		t.Fatal(got)
	}
	if got := reverseName("2001:db8::1"); got != "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa" {
		t.Fatal(got)
	}
	if got := reverseName("host.example.com"); got != "host.example.com" {
		t.Fatal(got)
	}
}

// A server that answers PTR, answers a CH TXT, and refuses everything else.
func TestPlainLookupOnTheWire(t *testing.T) {
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	port := strings.Split(l.LocalAddr().String(), ":")[1]
	l.Close()
	fakeDNS(t, "127.0.0.2", port, func(q string, qt uint16) reply {
		switch {
		case qt == dnsPTR && q == "10.2.0.192.in-addr.arpa.":
			return reply{flags: flagAA, an: []fakeRR{{q, dnsPTR, nameBytes("host.example.com.")}}}
		case qt == dnsA && q == "gone.example.com.":
			return reply{rcode: 3}
		case qt == dnsA && q == "www.example.com.":
			return reply{flags: flagAA, an: []fakeRR{aRR(q, "192.0.2.10")}}
		}
		return reply{rcode: 5}
	})
	run := func(target string, cfg map[string]any) runOutput {
		cfg["server"] = "127.0.0.2:" + port
		return runDNS(t.Context(), Check{Target: target, Config: cfg})
	}
	if o := run("192.0.2.10", map[string]any{"record_type": "PTR"}); o.Result.Status != "passed" || !strings.Contains(string(o.Result.Data), "host.example.com.") {
		t.Fatalf("PTR: %s %s %s", o.Result.Status, o.Result.Error, o.Result.Data)
	}
	if o := run("gone.example.com", map[string]any{}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "NXDOMAIN") {
		t.Fatalf("NXDOMAIN: %s", o.Result.Error)
	}
	if o := run("www.example.com", map[string]any{"record_type": "SOA"}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "REFUSED") {
		t.Fatalf("REFUSED: %s", o.Result.Error)
	}
	if o := run("www.example.com", map[string]any{"expect": "192.0.2.10"}); o.Result.Status != "passed" {
		t.Fatalf("A: %s", o.Result.Error)
	}
}
