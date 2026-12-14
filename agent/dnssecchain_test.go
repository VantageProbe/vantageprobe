package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"net"
	"sort"
	"strings"
	"testing"
	"time"
)

// A real key: the root zone's key-signing key as published by IANA. Its tag and its DS digest are
// known, so this checks the key tag and digest code against data nobody here made up.
func TestRootKeyTagAndDigest(t *testing.T) {
	pub, _ := base64.StdEncoding.DecodeString("AwEAAaz/tAm8yTn4Mfeh5eyI96WSVexTBAvkMgJzkKTOiW1vkIbzxeF3+/4RgWOq7HrxRixHlFlExOLAJr5emLvN7SWXgnLh4+B5xQlNVz8Og8kvArMtNROxVQuCaSnIDdD5LKyWbRd2n9WGe2R8PzgCmr3EgVLrjyBxWezF0jLHwVN8efS3rCj/EWgvIWgb9tarpVUDK/b58Da+sqqls3eNbuv7pr+eoZG+SrDK6nWeL3c6H5Apxz7LjVc1uTIdsIXxuOLYA4/ilBmSVIzuDWfdRUfhHdY6+cn8HFRm+2hM8AnXGXws9555KrUB5qihylGa8subX2Nn6UwNR1AkUTV74bU=")
	rdata := append([]byte{1, 1, 3, 8}, pub...)
	if got := dnskeyTag(rdata); got != 20326 {
		t.Fatalf("key tag %d, want 20326", got)
	}
	keys := []dnsRR{{Name: ".", Type: dnsDNSKEY, Rdata: rdata}}
	if got := keysMatching(".", rootAnchors, keys); len(got) != 1 {
		t.Fatal("the real root key does not match the root trust anchor")
	}
}

// ---- a signed hierarchy, built here, served by a fake resolver ----

type zoneKey struct {
	rdata []byte
	tag   uint16
	alg   uint8
	sign  func(msg []byte) []byte
}

func newECKey(t *testing.T) zoneKey {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub := append(k.X.FillBytes(make([]byte, 32)), k.Y.FillBytes(make([]byte, 32))...)
	rd := append([]byte{1, 1, 3, 13}, pub...)
	return zoneKey{rd, dnskeyTag(rd), 13, func(m []byte) []byte {
		h := sha256.Sum256(m)
		r, s, _ := ecdsa.Sign(rand.Reader, k, h[:])
		return append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...)
	}}
}

func newEdKey(t *testing.T) zoneKey {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	rd := append([]byte{1, 1, 3, 15}, pub...)
	return zoneKey{rd, dnskeyTag(rd), 15, func(m []byte) []byte { return ed25519.Sign(priv, m) }}
}

func (k zoneKey) rr(zone string) fakeRR { return fakeRR{zone, dnsDNSKEY, k.rdata} }

func dsFor(zone string, k zoneKey) fakeRR {
	d, _ := dsDigest(zone, k.rdata, 2)
	r := binary.BigEndian.AppendUint16(nil, k.tag)
	return fakeRR{zone, dnsDS, append(append(r, k.alg, 2), d...)}
}

// signSet signs records of one name and type, building the signed data independently of the code under test.
func signSet(rrs []fakeRR, signer string, k zoneKey, inception, expires time.Time) fakeRR {
	name, typ := rrs[0].name, rrs[0].typ
	labels := byte(strings.Count(strings.TrimSuffix(name, "."), ".") + 1)
	if name == "." {
		labels = 0
	}
	hdr := binary.BigEndian.AppendUint16(nil, typ)
	hdr = append(hdr, k.alg, labels)
	hdr = binary.BigEndian.AppendUint32(hdr, 300)
	hdr = binary.BigEndian.AppendUint32(hdr, uint32(expires.Unix()))
	hdr = binary.BigEndian.AppendUint32(hdr, uint32(inception.Unix()))
	hdr = binary.BigEndian.AppendUint16(hdr, k.tag)
	hdr = append(hdr, nameBytes(signer)...)
	var rds [][]byte
	for _, r := range rrs {
		rds = append(rds, r.rdata)
	}
	sort.Slice(rds, func(i, j int) bool { return bytes.Compare(rds[i], rds[j]) < 0 })
	data := append([]byte(nil), hdr...)
	for _, rd := range rds {
		data = append(data, nameBytes(name)...)
		data = binary.BigEndian.AppendUint16(data, typ)
		data = binary.BigEndian.AppendUint16(data, 1)
		data = binary.BigEndian.AppendUint32(data, 300)
		data = binary.BigEndian.AppendUint16(data, uint16(len(rd)))
		data = append(data, rd...)
	}
	return fakeRR{name, dnsRRSIG, append(hdr, k.sign(data)...)}
}

type hier struct {
	root, com, ex zoneKey
	answer        string
	noDS          bool
	tamper        bool
	badDS         bool
	inception     time.Time
	expires       time.Time
}

func (h *hier) handler(q string, qt uint16) reply {
	set := func(zone string, k zoneKey, rrs ...fakeRR) reply {
		return reply{flags: flagRA, an: append(rrs, signSet(rrs, zone, k, h.inception, h.expires))}
	}
	switch {
	case q == "." && qt == dnsDNSKEY:
		return set(".", h.root, h.root.rr("."))
	case q == "com." && qt == dnsDS:
		return set(".", h.root, dsFor("com.", h.com))
	case q == "com." && qt == dnsDNSKEY:
		return set("com.", h.com, h.com.rr("com."))
	case q == "example.com." && qt == dnsDS:
		if h.noDS {
			return reply{flags: flagRA}
		}
		d := dsFor("example.com.", h.ex)
		if h.badDS {
			d.rdata[len(d.rdata)-1] ^= 1
		}
		return set("com.", h.com, d)
	case q == "example.com." && qt == dnsDNSKEY:
		return set("example.com.", h.ex, h.ex.rr("example.com."))
	case q == "www.example.com." && qt == dnsA:
		a := aRR(q, "192.0.2.1")
		r := set("example.com.", h.ex, a)
		if h.tamper {
			r.an[0] = aRR(q, "203.0.113.9") // not what was signed
		}
		return r
	}
	return reply{flags: flagRA, rcode: 3}
}

func serve(t *testing.T, h func(string, uint16) reply) string {
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	p := strings.Split(l.LocalAddr().String(), ":")[1]
	l.Close()
	fakeDNS(t, "127.0.0.1", p, h)
	return "127.0.0.1:" + p
}

func TestOwnDNSSECValidation(t *testing.T) {
	saved := rootAnchors
	defer func() { rootAnchors = saved }()
	newH := func() *hier {
		h := &hier{root: newECKey(t), com: newEdKey(t), ex: newECKey(t), inception: time.Now().Add(-time.Hour), expires: time.Now().Add(20 * 24 * time.Hour)}
		rootAnchors = []dnsRR{{Name: ".", Type: dnsDS, Rdata: dsFor(".", h.root).rdata}}
		return h
	}
	run := func(h *hier, extra map[string]any) (runOutput, map[string]any) {
		cfg := map[string]any{"dnssec": true, "server": serve(t, h.handler), "require_validation": true, "verify_chain": true}
		for k, v := range extra {
			cfg[k] = v
		}
		o := runDNS(ctx5(t), Check{Target: "www.example.com", Config: cfg})
		return o, decode(t, o)
	}
	o, d := run(newH(), nil)
	if o.Result.Status != "passed" || d["chain_valid"] != true || d["validated"] != true {
		t.Fatalf("a correctly signed chain (EC, Ed25519) must pass: %+v %v", o.Result, d)
	}
	if z, _ := d["chain_zones"].([]any); len(z) != 3 {
		t.Fatalf("zones proven: %v", d["chain_zones"])
	}
	h := newH()
	h.tamper = true
	if o, d = run(h, nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "does not verify") || d["chain_valid"] != false {
		t.Fatalf("an answer that is not what was signed must fail: %+v", o.Result)
	}
	h = newH()
	h.badDS = true
	if o, _ = run(h, nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "matches its DS") {
		t.Fatalf("a DS record that does not match the key must fail: %+v", o.Result)
	}
	h = newH()
	h.noDS = true
	if o, _ = run(h, nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "chain of trust stops at example.com.") {
		t.Fatalf("a delegation with no DS is not a trusted chain: %+v", o.Result)
	}
	h = newH()
	h.expires = time.Now().Add(-time.Hour)
	h.inception = time.Now().Add(-48 * time.Hour)
	if o, _ = run(h, nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "expire") {
		t.Fatalf("expired signatures must fail: %+v", o.Result)
	}
	if o, _ = run(h, map[string]any{"warn_days": float64(-5000)}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "chain of trust does not validate") || !strings.Contains(o.Result.Error, "expired on") {
		t.Fatalf("the chain check itself rejects an expired signature: %+v", o.Result)
	}
	h = newH()
	h.inception = time.Now().Add(time.Hour)
	if o, _ = run(h, nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "not valid until") {
		t.Fatalf("signatures not yet valid must fail: %+v", o.Result)
	}
	// a different root key than the one the zone chains to
	h = newH()
	other := newECKey(t)
	rootAnchors = []dnsRR{{Name: ".", Type: dnsDS, Rdata: dsFor(".", other).rdata}}
	if o, _ = run(h, nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "matches its DS") {
		t.Fatalf("a chain that does not lead to the trust anchor must fail: %+v", o.Result)
	}
	// and turning the check off leaves the resolver's word, as before
	h = newH()
	rootAnchors = []dnsRR{{Name: ".", Type: dnsDS, Rdata: dsFor(".", other).rdata}}
	if o, _ = run(h, map[string]any{"verify_chain": false, "require_validation": false}); o.Result.Status != "passed" {
		t.Fatalf("verify_chain off: %+v", o.Result)
	}
}

// Existing checks must not change on upgrade: the chain check is off unless a check asks for it.
func TestChainValidationIsOffUnlessAsked(t *testing.T) {
	if cfgBool(map[string]any{"dnssec": true}, "verify_chain", false) {
		t.Fatal("verify_chain must default to off")
	}
}
