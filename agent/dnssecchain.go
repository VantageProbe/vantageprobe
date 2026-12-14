package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"time"
)

// Our own DNSSEC validation (RFC 4033 to 4035): from the root's trust anchor down to the signed
// answer, so the result does not rest on a resolver saying "AD". Every record the resolver hands
// over is treated as untrusted until a signature made by a key we already trust covers it.
//
// Not covered: proof that a name or a type does not exist (NSEC and NSEC3), so a delegation with
// no DS record is reported as "no DS at the parent, not proven", and an algorithm we cannot check
// (Ed448, the retired GOST) is reported as such, never as valid.

// The root zone's trust anchors (the DS records IANA publishes for its key-signing keys).
var rootAnchors = []dnsRR{
	{Name: ".", Type: dnsDS, KeyTag: 20326, Alg: 8, Rdata: mustHex("4f66" + "08" + "02" + "E06D44B80B8F1D39A95C0B0D7C65D08458E880409BBC683457104237C7F8EC8D")},
	{Name: ".", Type: dnsDS, KeyTag: 38696, Alg: 8, Rdata: mustHex("9728" + "08" + "02" + "683D2D0ACB8C9B712A1948B27F741219298D0A450D612C483AF444A4C0FB2B16")},
}

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

// errUnsupported marks what we cannot verify, as opposed to what fails to verify.
var errUnsupported = errors.New("unsupported")

// canonicalRdata is a record's data as it goes into a signature: names in lower case and never compressed.
func canonicalRdata(msg []byte, typ uint16, rd, n int) []byte {
	raw := msg[rd : rd+n]
	name := func(off int) ([]byte, int) {
		s, e, err := readName(msg, off)
		if err != nil {
			return nil, off
		}
		w, err := packName(strings.ToLower(s))
		if err != nil {
			return nil, off
		}
		return w, e
	}
	switch typ {
	case dnsNS, dnsCNAME, dnsPTR:
		if w, _ := name(rd); w != nil {
			return w
		}
	case dnsMX:
		if n > 2 {
			if w, _ := name(rd + 2); w != nil {
				return append(append([]byte(nil), raw[:2]...), w...)
			}
		}
	case dnsSOA:
		m, e := name(rd)
		if m == nil {
			break
		}
		r, e2 := name(e)
		if r == nil || e2+20 > len(msg) {
			break
		}
		return append(append(append([]byte(nil), m...), r...), msg[e2:e2+20]...)
	}
	return append([]byte(nil), raw...)
}

func dnskeyTag(rdata []byte) uint16 {
	var ac uint32
	for i, b := range rdata {
		if i&1 == 1 {
			ac += uint32(b)
		} else {
			ac += uint32(b) << 8
		}
	}
	ac += ac >> 16 & 0xFFFF
	return uint16(ac & 0xFFFF)
}

func dsDigest(owner string, dnskey []byte, digestType byte) ([]byte, error) {
	w, err := packName(strings.ToLower(owner))
	if err != nil {
		return nil, err
	}
	in := append(w, dnskey...)
	switch digestType {
	case 1:
		h := sha1.Sum(in)
		return h[:], nil
	case 2:
		h := sha256.Sum256(in)
		return h[:], nil
	case 4:
		h := sha512.Sum384(in)
		return h[:], nil
	}
	return nil, fmt.Errorf("digest type %d: %w", digestType, errUnsupported)
}

// keysMatching returns the DNSKEY records one of the DS records vouches for.
func keysMatching(owner string, ds, keys []dnsRR) []dnsRR {
	var out []dnsRR
	for _, k := range keys {
		if k.Type != dnsDNSKEY || len(k.Rdata) < 5 || k.Rdata[2] != 3 || binary.BigEndian.Uint16(k.Rdata)&0x0100 == 0 {
			continue
		}
		tag := dnskeyTag(k.Rdata)
		for _, d := range ds {
			if len(d.Rdata) < 5 || binary.BigEndian.Uint16(d.Rdata) != tag || d.Rdata[2] != k.Rdata[3] {
				continue
			}
			if sum, err := dsDigest(owner, k.Rdata, d.Rdata[3]); err == nil && bytes.Equal(sum, d.Rdata[4:]) {
				out = append(out, k)
				break
			}
		}
	}
	return out
}

func rsaKey(b []byte) (*rsa.PublicKey, error) {
	if len(b) < 3 {
		return nil, errors.New("short RSA key")
	}
	el, off := int(b[0]), 1
	if el == 0 {
		el, off = int(binary.BigEndian.Uint16(b[1:])), 3
	}
	if off+el >= len(b) {
		return nil, errors.New("short RSA key")
	}
	e := new(big.Int).SetBytes(b[off : off+el])
	if !e.IsInt64() || e.Int64() > 1<<31-1 {
		return nil, errors.New("RSA exponent too large")
	}
	return &rsa.PublicKey{E: int(e.Int64()), N: new(big.Int).SetBytes(b[off+el:])}, nil
}

func verifySig(alg uint8, pub, signed, sig []byte) error {
	switch alg {
	case 5, 7, 8, 10:
		k, err := rsaKey(pub)
		if err != nil {
			return err
		}
		var h crypto.Hash
		var sum []byte
		switch alg {
		case 5, 7:
			h = crypto.SHA1
			x := sha1.Sum(signed)
			sum = x[:]
		case 8:
			h = crypto.SHA256
			x := sha256.Sum256(signed)
			sum = x[:]
		default:
			h = crypto.SHA512
			x := sha512.Sum512(signed)
			sum = x[:]
		}
		return rsa.VerifyPKCS1v15(k, h, sum, sig)
	case 13, 14:
		curve, size := elliptic.P256(), 32
		sum := sha256.Sum256(signed)
		digest := sum[:]
		if alg == 14 {
			curve, size = elliptic.P384(), 48
			s := sha512.Sum384(signed)
			digest = s[:]
		}
		if len(pub) != 2*size || len(sig) != 2*size {
			return errors.New("wrong ECDSA key or signature length")
		}
		k, err := ecdsa.ParseUncompressedPublicKey(curve, append([]byte{4}, pub...)) // also checks the point is on the curve
		if err != nil {
			return errors.New("ECDSA key is not a valid point")
		}
		if !ecdsa.Verify(k, digest, new(big.Int).SetBytes(sig[:size]), new(big.Int).SetBytes(sig[size:])) {
			return errors.New("bad signature")
		}
		return nil
	case 15:
		if len(pub) != ed25519.PublicKeySize {
			return errors.New("wrong Ed25519 key length")
		}
		if !ed25519.Verify(ed25519.PublicKey(pub), signed, sig) {
			return errors.New("bad signature")
		}
		return nil
	}
	return fmt.Errorf("algorithm %d: %w", alg, errUnsupported)
}

// verifyRRset checks one set of records against the signatures over it and the keys we trust.
func verifyRRset(rrs, sigs, keys []dnsRR, now time.Time) error {
	if len(rrs) == 0 {
		return errors.New("no records to verify")
	}
	owner, typ := rrs[0].Name, rrs[0].Type
	var lastErr error = errors.New("no signature over these records")
	for _, sg := range sigs {
		if sg.Covered != typ || sg.Name != owner || sg.SigRdata == nil {
			continue
		}
		if now.Before(sg.Inception) {
			lastErr = fmt.Errorf("a signature is not valid until %s", sg.Inception.Format("2006-01-02"))
			continue
		}
		if now.After(sg.Expires) {
			lastErr = fmt.Errorf("the signature expired on %s", sg.Expires.Format("2006-01-02"))
			continue
		}
		for _, k := range keys {
			if k.Type != dnsDNSKEY || len(k.Rdata) < 5 || k.Rdata[3] != sg.Alg || dnskeyTag(k.Rdata) != sg.KeyTag || k.Name != sg.Signer {
				continue
			}
			if binary.BigEndian.Uint16(k.Rdata)&0x0080 != 0 { // revoked
				continue
			}
			signed, err := signedData(rrs, sg)
			if err != nil {
				lastErr = err
				continue
			}
			err = verifySig(sg.Alg, k.Rdata[4:], signed, sg.Sig)
			if err == nil {
				return nil
			}
			lastErr = err
		}
	}
	return lastErr
}

func signedData(rrs []dnsRR, sg dnsRR) ([]byte, error) {
	owner := rrs[0].Name
	labels := 0
	for _, l := range strings.Split(strings.TrimSuffix(owner, "."), ".") {
		if l != "" {
			labels++
		}
	}
	if strings.HasPrefix(owner, "*.") {
		labels--
	}
	if int(sg.Labels) > labels {
		return nil, errors.New("signature claims more labels than the name has")
	}
	if int(sg.Labels) < labels { // made for a wildcard: the name signed is the wildcard
		parts := strings.Split(strings.TrimSuffix(owner, "."), ".")
		owner = "*." + strings.Join(parts[len(parts)-int(sg.Labels):], ".") + "."
		if sg.Labels == 0 {
			owner = "*."
		}
	}
	w, err := packName(strings.ToLower(owner))
	if err != nil {
		return nil, err
	}
	sorted := make([][]byte, 0, len(rrs))
	for _, r := range rrs {
		sorted = append(sorted, r.Rdata)
	}
	sort.Slice(sorted, func(i, j int) bool { return bytes.Compare(sorted[i], sorted[j]) < 0 })
	out := append([]byte(nil), sg.SigRdata...)
	for i, rd := range sorted {
		if i > 0 && bytes.Equal(rd, sorted[i-1]) {
			continue
		}
		out = append(out, w...)
		out = binary.BigEndian.AppendUint16(out, rrs[0].Type)
		out = binary.BigEndian.AppendUint16(out, 1)
		out = binary.BigEndian.AppendUint32(out, sg.Original)
		out = binary.BigEndian.AppendUint16(out, uint16(len(rd)))
		out = append(out, rd...)
	}
	return out, nil
}

func ofType(rrs []dnsRR, t uint16, owner string) []dnsRR {
	var out []dnsRR
	for _, r := range rrs {
		if r.Type == t && r.Name == owner {
			out = append(out, r)
		}
	}
	return out
}

// chainResult says how far the proof went.
type chainResult struct {
	Zones    []string // the zones whose keys were proven, root first
	Signer   string
	Insecure string // a delegation with no DS: the zone from which the name is not signed
}

// validateChain proves the answer for name and type from the root down. The resolver is only a
// source of records; nothing it says about validity is used.
func validateChain(ctx context.Context, ask func(name string, qt uint16) (*dnsMsg, error), name string, qt uint16, now time.Time) (*chainResult, error) {
	ans, err := ask(name, qt)
	if err != nil {
		return nil, err
	}
	answer := ofType(ans.An, qt, name)
	sigs := ofType(ans.An, dnsRRSIG, name)
	if len(answer) == 0 {
		// a name that is an alias answers with the alias; follow what is signed and present
		for _, r := range ans.An {
			if r.Type == dnsCNAME && r.Name == name {
				answer, qt = ofType(ans.An, dnsCNAME, name), dnsCNAME
				break
			}
		}
		if len(answer) == 0 {
			return nil, errors.New("the answer has no record of that type to verify (an empty answer needs a proof of non-existence, which is not checked)")
		}
	}
	if len(sigs) == 0 {
		return &chainResult{Insecure: "."}, nil
	}
	signer := sigs[0].Signer
	for _, s := range sigs {
		if s.Covered == qt {
			signer = s.Signer
			break
		}
	}
	if signer == "" || (name != signer && !strings.HasSuffix(name, "."+signer) && signer != ".") {
		return nil, fmt.Errorf("signed by %s, which is not above %s", signer, name)
	}
	// the zones from the root to the signer
	zones := []string{"."}
	if signer != "." {
		parts := strings.Split(strings.TrimSuffix(signer, "."), ".")
		for i := len(parts) - 1; i >= 0; i-- {
			zones = append(zones, strings.Join(parts[i:], ".")+".")
		}
	}
	res := &chainResult{Signer: signer}
	var trusted []dnsRR
	for i, z := range zones {
		var ds []dnsRR
		if i == 0 {
			ds = rootAnchors
		} else {
			dm, err := ask(z, dnsDS)
			if err != nil {
				return nil, fmt.Errorf("asking for the DS record of %s: %w", z, err)
			}
			ds = ofType(dm.An, dnsDS, z)
			if len(ds) == 0 {
				res.Insecure = z
				return res, nil
			}
			if err := verifyRRset(ds, ofType(dm.An, dnsRRSIG, z), trusted, now); err != nil {
				return nil, fmt.Errorf("the DS record of %s does not verify against the keys of %s: %w", z, zones[i-1], err)
			}
		}
		km, err := ask(z, dnsDNSKEY)
		if err != nil {
			return nil, fmt.Errorf("asking for the keys of %s: %w", z, err)
		}
		keys := ofType(km.An, dnsDNSKEY, z)
		anchors := keysMatching(z, ds, keys)
		if len(anchors) == 0 {
			return nil, fmt.Errorf("none of the keys of %s matches its DS record", z)
		}
		if err := verifyRRset(keys, ofType(km.An, dnsRRSIG, z), anchors, now); err != nil {
			return nil, fmt.Errorf("the key set of %s is not signed by the key its DS record names: %w", z, err)
		}
		trusted = keys
		res.Zones = append(res.Zones, z)
	}
	if err := verifyRRset(answer, sigs, trusted, now); err != nil {
		return nil, fmt.Errorf("the answer does not verify against the keys of %s: %w", signer, err)
	}
	return res, nil
}
