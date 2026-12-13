package main

import (
	"bufio"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"net/textproto"
	"strconv"
	"strings"
	"time"
)

// SIP REGISTER with digest authentication (RFC 3261 section 22, RFC 8760 for SHA-256): the test a
// phone does when it signs in. The check registers, reads the challenge, answers it, and by default
// removes the registration again so the monitor leaves nothing behind.

type sipConn struct {
	conn  net.Conn
	r     *bufio.Reader
	proto string
	local string
}

// sipReply is the final response to a request (provisional 1xx answers are skipped).
type sipReply struct {
	code   int
	reason string
	hdr    textproto.MIMEHeader
	rtt    time.Duration
}

func (s *sipConn) do(ctx context.Context, req string) (*sipReply, error) {
	if dl, ok := ctx.Deadline(); ok {
		_ = s.conn.SetDeadline(dl)
	}
	sent := time.Now()
	if _, err := s.conn.Write([]byte(req)); err != nil {
		return nil, err
	}
	tp := textproto.NewReader(s.r)
	for {
		line, err := tp.ReadLine()
		if err != nil {
			return nil, fmt.Errorf("no SIP response: %w", err)
		}
		parts := strings.SplitN(line, " ", 3)
		if len(parts) < 2 || !strings.HasPrefix(parts[0], "SIP/2.0") {
			return nil, fmt.Errorf("not a SIP response: %q", line)
		}
		code, _ := strconv.Atoi(parts[1])
		hdr, err := tp.ReadMIMEHeader()
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		if n, _ := strconv.Atoi(hdr.Get("Content-Length")); n > 0 {
			_, _ = io.CopyN(io.Discard, s.r, int64(n)) // a datagram's body must not be read as the next response
		}
		if code < 200 {
			continue
		}
		reason := ""
		if len(parts) > 2 {
			reason = parts[2]
		}
		return &sipReply{code: code, reason: reason, hdr: hdr, rtt: time.Since(sent)}, nil
	}
}

type digestChallenge struct {
	realm, nonce, opaque, algorithm, qop string
}

// parseDigest reads a WWW-Authenticate or Proxy-Authenticate value.
func parseDigest(v string) (digestChallenge, bool) {
	v = strings.TrimSpace(v)
	if len(v) < 7 || !strings.EqualFold(v[:7], "digest ") {
		return digestChallenge{}, false
	}
	ch := digestChallenge{algorithm: "MD5"}
	rest := v[7:]
	for len(rest) > 0 {
		rest = strings.TrimLeft(rest, " ,")
		eq := strings.IndexByte(rest, '=')
		if eq < 0 {
			break
		}
		key := strings.ToLower(strings.TrimSpace(rest[:eq]))
		rest = rest[eq+1:]
		var val string
		if strings.HasPrefix(rest, `"`) {
			end := strings.IndexByte(rest[1:], '"')
			if end < 0 {
				break
			}
			val, rest = rest[1:1+end], rest[2+end:]
		} else {
			end := strings.IndexByte(rest, ',')
			if end < 0 {
				end = len(rest)
			}
			val, rest = strings.TrimSpace(rest[:end]), rest[end:]
		}
		switch key {
		case "realm":
			ch.realm = val
		case "nonce":
			ch.nonce = val
		case "opaque":
			ch.opaque = val
		case "algorithm":
			ch.algorithm = val
		case "qop":
			ch.qop = val
		}
	}
	return ch, ch.nonce != ""
}

// digestResponse computes the credentials header value for one request.
func digestResponse(ch digestChallenge, user, pass, method, uri, cnonce string, nc int) (string, error) {
	var h func() hash.Hash
	switch strings.ToUpper(ch.algorithm) {
	case "MD5", "":
		h = md5.New
	case "SHA-256":
		h = sha256.New
	default:
		return "", fmt.Errorf("the server asked for the digest algorithm %s, which is not supported (MD5 and SHA-256 are)", ch.algorithm)
	}
	sum := func(s string) string {
		x := h()
		x.Write([]byte(s))
		return hex.EncodeToString(x.Sum(nil))
	}
	ha1 := sum(user + ":" + ch.realm + ":" + pass)
	ha2 := sum(method + ":" + uri)
	qop := ""
	for _, q := range strings.Split(ch.qop, ",") {
		if strings.TrimSpace(q) == "auth" {
			qop = "auth"
		}
	}
	var resp string
	out := fmt.Sprintf(`Digest username=%q, realm=%q, nonce=%q, uri=%q, algorithm=%s`, user, ch.realm, ch.nonce, uri, ch.algorithm)
	if qop != "" {
		ncs := fmt.Sprintf("%08x", nc)
		resp = sum(ha1 + ":" + ch.nonce + ":" + ncs + ":" + cnonce + ":" + qop + ":" + ha2)
		out += fmt.Sprintf(`, qop=auth, nc=%s, cnonce=%q`, ncs, cnonce)
	} else {
		resp = sum(ha1 + ":" + ch.nonce + ":" + ha2)
	}
	out += fmt.Sprintf(`, response=%q`, resp)
	if ch.opaque != "" {
		out += fmt.Sprintf(`, opaque=%q`, ch.opaque)
	}
	return out, nil
}

// registerRequest builds a REGISTER; auth is the full header line (or empty).
func (s *sipConn) registerRequest(domain, user string, cseq, expires int, callID, tag, branch, auth string) string {
	lh, lp, _ := net.SplitHostPort(s.local)
	req := fmt.Sprintf("REGISTER sip:%s SIP/2.0\r\nVia: SIP/2.0/%s %s:%s;branch=%s;rport\r\nMax-Forwards: 70\r\nFrom: <sip:%s@%s>;tag=%s\r\nTo: <sip:%s@%s>\r\nCall-ID: %s\r\nCSeq: %d REGISTER\r\nContact: <sip:%s@%s:%s>;expires=%d\r\nExpires: %d\r\nUser-Agent: vantageprobe/%s\r\n",
		domain, s.proto, lh, lp, branch, user, domain, tag, user, domain, callID, cseq, user, lh, lp, expires, expires, version)
	if auth != "" {
		req += auth + "\r\n"
	}
	return req + "Content-Length: 0\r\n\r\n"
}

func runSIPRegister(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "5060")
	transport := strings.ToLower(cfgString(c.Config, "transport", "udp"))
	user := cfgString(c.Config, "username", "")
	pass := cfgString(c.Config, "password", "")
	if user == "" {
		return failed(errors.New("SIP registration needs a username"))
	}
	authUser := cfgString(c.Config, "auth_username", user)
	domain := cfgString(c.Config, "domain", host)
	expires := clampInt(cfgInt(c.Config, "expires", 60), 10, 3600)
	var d net.Dialer
	start := time.Now()
	conn, err := d.DialContext(ctx, transport, net.JoinHostPort(host, port))
	if err != nil {
		return failed(err)
	}
	defer conn.Close()
	s := &sipConn{conn: conn, r: bufio.NewReader(conn), proto: strings.ToUpper(transport), local: conn.LocalAddr().String()}
	callID, tag := randHex(8)+"@vantageprobe", randHex(3)
	uri := "sip:" + domain
	steps := map[string]int64{}
	data := map[string]any{"transport": s.proto, "domain": domain, "username": user}
	fail := func(msg string) runOutput {
		out := runOutput{Result: Result{Status: "failed", Error: msg, DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
		return out
	}
	cseq := 1
	send := func(exp int, label string) (*sipReply, error) {
		cseq++
		rep, err := s.do(ctx, s.registerRequest(domain, user, cseq, exp, callID, tag, "z9hG4bK"+randHex(4), ""))
		if err != nil {
			return nil, err
		}
		if rep.code != 401 && rep.code != 407 {
			steps[label] = ms(rep.rtt)
			return rep, nil
		}
		steps[label+"_challenge"] = ms(rep.rtt)
		hv := rep.hdr.Get("WWW-Authenticate")
		hname := "Authorization"
		if rep.code == 407 {
			hv, hname = rep.hdr.Get("Proxy-Authenticate"), "Proxy-Authorization"
		}
		ch, ok := parseDigest(hv)
		if !ok {
			return nil, fmt.Errorf("the server asked for authentication it did not describe as Digest (%q)", hv)
		}
		// every request starts with a fresh challenge, so the nonce is used once: nc is always 1
		resp, err := digestResponse(ch, authUser, pass, "REGISTER", uri, randHex(8), 1)
		if err != nil {
			return nil, err
		}
		cseq++
		rep, err = s.do(ctx, s.registerRequest(domain, user, cseq, exp, callID, tag, "z9hG4bK"+randHex(4), hname+": "+resp))
		if err != nil {
			return nil, err
		}
		steps[label] = ms(rep.rtt)
		return rep, nil
	}
	cseq = 0
	rep, err := send(expires, "register")
	if err != nil {
		return fail(err.Error())
	}
	data["status_code"], data["reason"] = rep.code, rep.reason
	switch {
	case rep.code == 401 || rep.code == 407:
		data["registered"] = false
		return fail(fmt.Sprintf("SIP server refused the credentials (%d %s): wrong username or password", rep.code, rep.reason))
	case rep.code == 403:
		data["registered"] = false
		return fail("SIP server forbids this registration (403 " + rep.reason + "): wrong credentials or the account is not allowed")
	case rep.code < 200 || rep.code >= 300:
		data["registered"] = false
		return fail(fmt.Sprintf("SIP server answered %d %s to the registration", rep.code, rep.reason))
	}
	data["registered"] = true
	if g := rep.hdr.Get("Expires"); g != "" {
		if n, err := strconv.Atoi(g); err == nil {
			data["expires_granted"] = n
		}
	}
	if server := rep.hdr.Get("Server"); server != "" {
		data["server"] = server
	}
	if !cfgBool(c.Config, "keep_registered", false) {
		if un, err := send(0, "unregister"); err != nil || un.code < 200 || un.code >= 300 {
			data["unregistered"] = false // the binding expires on its own
		} else {
			data["unregistered"] = true
		}
	}
	return runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
}
