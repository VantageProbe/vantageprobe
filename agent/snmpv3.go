package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/des"
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"strings"
	"time"
)

// SNMPv3 with the user-based security model (RFC 3414, AES in RFC 3826), written out here like the
// rest of the SNMP client. Authentication: MD5, SHA-1 and the SHA-2 family. Privacy: DES and
// AES-128. The three security levels follow from what is configured: no passwords is noAuthNoPriv,
// an authentication password is authNoPriv, and both is authPriv.

const (
	usmFlagAuth       = 0x01
	usmFlagPriv       = 0x02
	usmFlagReportable = 0x04
	pduReport         = 0xA8
)

// errUSMResync means the device said our clock is outside its window; usm has been updated with the
// time it gave, so the request should be built again and sent.
var errUSMResync = errors.New("SNMPv3 time window")

// the usmStats counters a device reports when it refuses a message
var usmReports = map[string]string{
	"1.3.6.1.6.3.15.1.1.1.0": "the device does not support that security level",
	"1.3.6.1.6.3.15.1.1.3.0": "the device does not know that user name",
	"1.3.6.1.6.3.15.1.1.5.0": "wrong authentication password or algorithm",
	"1.3.6.1.6.3.15.1.1.6.0": "the device could not decrypt the message (wrong privacy password or algorithm)",
}

const (
	usmUnknownEngine = "1.3.6.1.6.3.15.1.1.4.0"
	usmNotInWindow   = "1.3.6.1.6.3.15.1.1.2.0"
)

type usm struct {
	user, ctxName       string
	authName, privName  string
	authPass, privPass  string
	newHash             func() hash.Hash
	macLen              int
	engineID            []byte
	boots, etime        int64
	synced              time.Time
	authKey, privKey    []byte
	salt                uint64
	hasEngine, hasClock bool
}

func usmHash(name string) (func() hash.Hash, int, error) {
	switch strings.ToLower(strings.ReplaceAll(name, "-", "")) {
	case "md5":
		return md5.New, 12, nil
	case "sha", "sha1":
		return sha1.New, 12, nil
	case "sha224":
		return sha256.New224, 16, nil
	case "sha256":
		return sha256.New, 24, nil
	case "sha384":
		return sha512.New384, 32, nil
	case "sha512":
		return sha512.New, 48, nil
	}
	return nil, 0, fmt.Errorf("SNMPv3 authentication protocol %q is not supported (use md5, sha, sha224, sha256, sha384 or sha512)", name)
}

func newUSM(cfg map[string]any) (*usm, error) {
	u := &usm{
		user:     cfgString(cfg, "user", ""),
		ctxName:  cfgString(cfg, "context", ""),
		authPass: cfgString(cfg, "auth_password", ""),
		privPass: cfgString(cfg, "priv_password", ""),
	}
	if u.user == "" {
		return nil, errors.New("SNMPv3 needs a user name")
	}
	if u.authPass != "" {
		u.authName = cfgString(cfg, "auth_protocol", "sha")
		var err error
		if u.newHash, u.macLen, err = usmHash(u.authName); err != nil {
			return nil, err
		}
		if len(u.authPass) < 8 {
			return nil, errors.New("SNMPv3 authentication password must be at least 8 characters")
		}
	}
	if u.privPass != "" {
		if u.authPass == "" {
			return nil, errors.New("SNMPv3 privacy needs an authentication password too")
		}
		if len(u.privPass) < 8 {
			return nil, errors.New("SNMPv3 privacy password must be at least 8 characters")
		}
		switch strings.ToLower(strings.ReplaceAll(cfgString(cfg, "priv_protocol", "aes"), "-", "")) {
		case "des":
			u.privName = "des"
		case "aes", "aes128":
			u.privName = "aes"
		default:
			return nil, fmt.Errorf("SNMPv3 privacy protocol %q is not supported (use aes or des)", cfgString(cfg, "priv_protocol", ""))
		}
	}
	var b [8]byte
	_, _ = rand.Read(b[:])
	u.salt = binary.BigEndian.Uint64(b[:])
	return u, nil
}

// usmLocalKey turns a password into the key for one device (RFC 3414 appendix A.2).
func usmLocalKey(h func() hash.Hash, pass string, engine []byte) []byte {
	hh := h()
	pw := []byte(pass)
	buf := make([]byte, 64)
	idx := 0
	for i := 0; i < 16384; i++ { // one mebibyte of the password repeated
		for j := range buf {
			buf[j] = pw[idx%len(pw)]
			idx++
		}
		hh.Write(buf)
	}
	ku := hh.Sum(nil)
	hh = h()
	hh.Write(ku)
	hh.Write(engine)
	hh.Write(ku)
	return hh.Sum(nil)
}

func (u *usm) level() byte {
	var f byte
	if u.authName != "" {
		f |= usmFlagAuth
	}
	if u.privName != "" {
		f |= usmFlagPriv
	}
	return f
}

func (u *usm) engineTime() int64 {
	return u.etime + int64(time.Since(u.synced).Seconds())
}

func (u *usm) setEngine(id []byte) {
	u.engineID = append([]byte(nil), id...)
	u.hasEngine = true
	if u.authName != "" {
		u.authKey = usmLocalKey(u.newHash, u.authPass, u.engineID)
		if u.privName != "" {
			// the privacy key uses the same hash as authentication
			u.privKey = usmLocalKey(u.newHash, u.privPass, u.engineID)
		}
	}
}

func (u *usm) setClock(boots, t int64) {
	u.boots, u.etime, u.synced = boots, t, time.Now()
	u.hasClock = true
}

// ensure finds the device's engine ID and clock (RFC 3414 section 4) before the first request.
func (u *usm) ensure(ctx context.Context, c *snmpClient) error {
	if u.hasEngine && u.hasClock {
		return nil
	}
	id := time.Now().UnixNano()&0x7fffffff + 1
	body, _ := buildPDU(pduGet, id, 0, 0, nil)
	scoped := tlv(berSeq, append(append(tlv(berOctets, nil), tlv(berOctets, nil)...), body...))
	msg := u.assemble(id, usmFlagReportable, nil, 0, 0, "", nil, scoped)
	var last error
	for try := 0; try < 2; try++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		deadline := time.Now().Add(c.timeout)
		if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
			deadline = dl
		}
		_ = c.conn.SetDeadline(deadline)
		if _, err := c.conn.Write(msg); err != nil {
			return err
		}
		buf := make([]byte, 65535)
		n, err := c.conn.Read(buf)
		if err != nil {
			last = errors.New("no SNMP response (wrong address or port, or the device does not answer SNMPv3)")
			continue
		}
		p, err := parseUSMEnvelope(buf[:n])
		if err != nil {
			return err
		}
		if len(p.engineID) == 0 {
			return errors.New("the device did not give its SNMP engine ID (is SNMPv3 enabled on it?)")
		}
		u.setEngine(p.engineID)
		u.setClock(p.boots, p.time)
		return nil
	}
	return last
}

// assemble builds a message. scoped is the plain scoped PDU; it is encrypted here when privacy is on.
func (u *usm) assemble(msgID int64, flags byte, engine []byte, boots, t int64, user string, authParams []byte, scoped []byte) []byte {
	priv := []byte{}
	data := scoped
	if flags&usmFlagPriv != 0 {
		var salt [8]byte
		u.salt++
		binary.BigEndian.PutUint64(salt[:], u.salt)
		var enc []byte
		switch u.privName {
		case "des":
			var s [8]byte
			binary.BigEndian.PutUint32(s[:4], uint32(boots))
			copy(s[4:], salt[4:])
			priv = s[:]
			enc = desCrypt(u.privKey, s[:], scoped, true)
		default:
			priv = salt[:]
			enc = aesCrypt(u.privKey, boots, t, salt[:], scoped, true)
		}
		data = tlv(berOctets, enc)
	}
	sec := tlv(berSeq, bytes.Join([][]byte{
		tlv(berOctets, engine), berInteger(boots), berInteger(t), tlv(berOctets, []byte(user)),
		tlv(berOctets, authParams), tlv(berOctets, priv),
	}, nil))
	global := tlv(berSeq, bytes.Join([][]byte{berInteger(msgID), berInteger(65507), tlv(berOctets, []byte{flags}), berInteger(3)}, nil))
	return tlv(berSeq, bytes.Join([][]byte{berInteger(3), global, tlv(berOctets, sec), data}, nil))
}

// request builds a signed (and, with privacy, encrypted) request.
func (u *usm) request(pdu byte, id int64, a, b int64, oids []string) ([]byte, error) {
	body, err := buildPDU(pdu, id, a, b, oids)
	if err != nil {
		return nil, err
	}
	scoped := tlv(berSeq, append(append(tlv(berOctets, u.engineID), tlv(berOctets, []byte(u.ctxName))...), body...))
	flags := u.level() | usmFlagReportable
	boots, t := u.boots, u.engineTime()
	if u.authName == "" {
		return u.assemble(id, flags, u.engineID, boots, t, u.user, nil, scoped), nil
	}
	// The signature covers the whole message with its own field zeroed. Encryption picks a fresh
	// salt on each assemble, so keep the salt fixed between the two passes.
	saved := u.salt
	zero := make([]byte, u.macLen)
	msg := u.assemble(id, flags, u.engineID, boots, t, u.user, zero, scoped)
	mac := hmac.New(u.newHash, u.authKey)
	mac.Write(msg)
	sum := mac.Sum(nil)[:u.macLen]
	u.salt = saved
	return u.assemble(id, flags, u.engineID, boots, t, u.user, sum, scoped), nil
}

type usmEnvelope struct {
	msgID                int64
	flags                byte
	engineID             []byte
	boots, time          int64
	user                 string
	authParams, privSalt []byte
	authOffset           int
	data                 []byte // the scoped PDU, or the ciphertext
	dataTag              byte
}

func parseUSMEnvelope(buf []byte) (*usmEnvelope, error) {
	r := &berReader{buf}
	tag, msg, err := r.next()
	if err != nil || tag != berSeq {
		return nil, errors.New("not an SNMP message")
	}
	m := &berReader{msg}
	_, ver, err := m.next()
	if err != nil || decodeInt(ver) != 3 {
		return nil, errors.New("the device answered in a different SNMP version")
	}
	_, global, err := m.next()
	if err != nil {
		return nil, err
	}
	g := &berReader{global}
	e := &usmEnvelope{}
	_, mid, _ := g.next()
	_, _, _ = g.next()
	_, fl, _ := g.next()
	_, model, err := g.next()
	if err != nil || len(fl) != 1 {
		return nil, errors.New("malformed SNMPv3 header")
	}
	if decodeInt(model) != 3 {
		return nil, errors.New("the device uses a security model other than USM")
	}
	e.msgID, e.flags = decodeInt(mid), fl[0]
	_, secOct, err := m.next()
	if err != nil {
		return nil, err
	}
	st, sec, err := (&berReader{secOct}).next()
	if err != nil || st != berSeq {
		return nil, errors.New("malformed SNMPv3 security parameters")
	}
	s := &berReader{sec}
	_, e.engineID, _ = s.next()
	_, b, _ := s.next()
	_, t, _ := s.next()
	_, user, _ := s.next()
	_, auth, _ := s.next()
	_, salt, err := s.next()
	if err != nil {
		return nil, errors.New("malformed SNMPv3 security parameters")
	}
	e.boots, e.time, e.user = decodeInt(b), decodeInt(t), string(user)
	e.authParams, e.privSalt = auth, salt
	e.authOffset = cap(buf) - cap(auth)
	e.dataTag, e.data, err = m.next()
	return e, err
}

// response checks and opens a reply: signature, decryption, reports.
func (u *usm) response(buf []byte, wantID int64) ([]snmpVar, error) {
	e, err := parseUSMEnvelope(buf)
	if err != nil {
		return nil, err
	}
	if e.flags&usmFlagAuth != 0 && u.authName != "" {
		if len(e.authParams) != u.macLen {
			return nil, errors.New("SNMPv3 reply has a signature of the wrong length")
		}
		cp := append([]byte(nil), buf...)
		for i := 0; i < u.macLen; i++ {
			cp[e.authOffset+i] = 0
		}
		mac := hmac.New(u.newHash, u.authKey)
		mac.Write(cp)
		if !hmac.Equal(mac.Sum(nil)[:u.macLen], e.authParams) {
			return nil, errors.New("SNMPv3 reply failed its signature check (wrong authentication password or algorithm)")
		}
	}
	var plain []byte
	if e.flags&usmFlagPriv != 0 {
		if u.privName == "" || e.dataTag != berOctets {
			return nil, errors.New("SNMPv3 reply is encrypted but no privacy is configured")
		}
		if len(e.privSalt) != 8 {
			return nil, errors.New("SNMPv3 reply has a bad privacy salt")
		}
		switch u.privName {
		case "des":
			if len(e.data)%8 != 0 {
				return nil, errors.New("SNMPv3 reply is not a whole number of DES blocks")
			}
			plain = desCrypt(u.privKey, e.privSalt, e.data, false)
		default:
			plain = aesCrypt(u.privKey, e.boots, e.time, e.privSalt, e.data, false)
		}
	} else {
		// a plain scoped PDU is the data itself
		plain = e.data
		if e.dataTag == berSeq {
			plain = tlv(berSeq, e.data)
		}
	}
	st, sp, err := (&berReader{plain}).next()
	if err != nil || st != berSeq {
		return nil, errors.New("SNMPv3 reply could not be read (wrong privacy password or algorithm?)")
	}
	r := &berReader{sp}
	_, _, _ = r.next() // context engine
	_, _, _ = r.next() // context name
	pt, pdu, err := r.next()
	if err != nil {
		return nil, errors.New("SNMPv3 reply could not be read (wrong privacy password or algorithm?)")
	}
	if pt == pduReport {
		return nil, u.report(e, pdu)
	}
	if e.flags&usmFlagAuth != 0 && u.authName != "" {
		u.setClock(e.boots, e.time)
	}
	return parsePDU(pt, pdu, wantID)
}

func (u *usm) report(e *usmEnvelope, pdu []byte) error {
	p := &berReader{pdu}
	_, _, _ = p.next()
	_, _, _ = p.next()
	_, _, _ = p.next()
	_, list, err := p.next()
	if err != nil {
		return errors.New("the device refused the SNMPv3 request")
	}
	_, vb, err := (&berReader{list}).next()
	if err != nil {
		return errors.New("the device refused the SNMPv3 request")
	}
	v, err := parseVar(vb)
	if err != nil {
		return errors.New("the device refused the SNMPv3 request")
	}
	switch v.OID {
	case usmNotInWindow:
		u.setClock(e.boots, e.time)
		if len(e.engineID) > 0 && !bytes.Equal(e.engineID, u.engineID) {
			u.setEngine(e.engineID)
		}
		return errUSMResync
	case usmUnknownEngine:
		if len(e.engineID) > 0 {
			u.setEngine(e.engineID)
			u.setClock(e.boots, e.time)
			return errUSMResync
		}
	}
	if why, ok := usmReports[v.OID]; ok {
		return errors.New("SNMPv3: " + why)
	}
	return fmt.Errorf("the device refused the SNMPv3 request (%s)", v.OID)
}

func desCrypt(key, salt, data []byte, encrypt bool) []byte {
	block, err := des.NewCipher(key[:8])
	if err != nil {
		return nil
	}
	iv := make([]byte, 8)
	for i := range iv {
		iv[i] = key[8+i] ^ salt[i]
	}
	if encrypt {
		pad := (8 - len(data)%8) % 8
		data = append(append([]byte(nil), data...), make([]byte, pad)...)
		out := make([]byte, len(data))
		cipher.NewCBCEncrypter(block, iv).CryptBlocks(out, data)
		return out
	}
	out := make([]byte, len(data))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(out, data)
	return out
}

func aesCrypt(key []byte, boots, t int64, salt, data []byte, encrypt bool) []byte {
	block, err := aes.NewCipher(key[:16])
	if err != nil {
		return nil
	}
	iv := make([]byte, 16)
	binary.BigEndian.PutUint32(iv[0:4], uint32(boots))
	binary.BigEndian.PutUint32(iv[4:8], uint32(t))
	copy(iv[8:], salt)
	out := make([]byte, len(data))
	if encrypt {
		cipher.NewCFBEncrypter(block, iv).XORKeyStream(out, data) //nolint:staticcheck // AES-CFB is what the USM privacy protocol (RFC 3826) specifies
	} else {
		cipher.NewCFBDecrypter(block, iv).XORKeyStream(out, data) //nolint:staticcheck // AES-CFB is what the USM privacy protocol (RFC 3826) specifies
	}
	return out
}
