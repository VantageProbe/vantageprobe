package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"net"
	"net/smtp"
	"net/textproto"
	"strconv"
	"strings"
	"time"
)

func cfgBool(c map[string]any, key string, def bool) bool {
	switch v := c[key].(type) {
	case bool:
		return v
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "true", "on", "yes", "1":
			return true
		case "false", "off", "no", "0":
			return false
		}
	}
	return def
}

func hostPort(target, def string) (host, port string) {
	host, port = target, def
	if h, p, err := net.SplitHostPort(target); err == nil {
		host, port = h, p
	}
	return
}

// certFacts summarises a TLS connection's leaf certificate for the details panel.
func certFacts(cs tls.ConnectionState) map[string]any {
	out := map[string]any{"tls_version": tls.VersionName(cs.Version)}
	if len(cs.PeerCertificates) > 0 {
		leaf := cs.PeerCertificates[0]
		out["subject"], out["issuer"] = leaf.Subject.CommonName, leaf.Issuer.CommonName
		out["not_after"] = leaf.NotAfter.UTC().Format(time.RFC3339)
		out["days_left"] = int(time.Until(leaf.NotAfter).Hours() / 24)
	}
	return out
}

func verifyChain(cs tls.ConnectionState, host string) error {
	if len(cs.PeerCertificates) == 0 {
		return fmt.Errorf("server sent no certificate")
	}
	inter := x509.NewCertPool()
	for _, ic := range cs.PeerCertificates[1:] {
		inter.AddCert(ic)
	}
	_, err := cs.PeerCertificates[0].Verify(x509.VerifyOptions{DNSName: host, Intermediates: inter, Roots: trustPool()})
	return err
}

// ---- SMTP: connect, greet, optionally STARTTLS, authenticate and check that a recipient is (or is
// not) accepted. Nothing is ever sent. ----

func runSMTP(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "25")
	verify := cfgBool(c.Config, "verify", true)
	steps := map[string]int64{}
	start := time.Now()
	var d net.Dialer
	raw, di, err := dialTimed(ctx, &d, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(start))
	}
	di.record(steps, start)
	if dl, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(dl)
	}
	data := map[string]any{}
	conn := raw
	if port == "465" || cfgBool(c.Config, "implicit_tls", false) {
		t0 := time.Now()
		tc := tls.Client(raw, &tls.Config{ServerName: host, InsecureSkipVerify: true})
		if err := tc.HandshakeContext(ctx); err != nil {
			raw.Close()
			return failed(fmt.Errorf("TLS handshake: %w", err))
		}
		steps["tls"] = ms(time.Since(t0))
		for k, v := range certFacts(tc.ConnectionState()) {
			data[k] = v
		}
		if verify {
			if verr := verifyChain(tc.ConnectionState(), host); verr != nil {
				tc.Close()
				return runOutput{Result: Result{Status: "failed", Error: "certificate is not trusted: " + verr.Error(), Steps: steps, Data: mustJSON(data)}}
			}
		}
		conn = tc
	}
	t0 := time.Now()
	cl, err := smtp.NewClient(conn, host)
	if err != nil {
		conn.Close()
		return failed(fmt.Errorf("no SMTP greeting: %w", err))
	}
	defer cl.Close()
	steps["banner"] = ms(time.Since(t0))
	t0 = time.Now()
	if err := cl.Hello(getenv("AGENT_NAME", "vantageprobe")); err != nil {
		return failed(fmt.Errorf("EHLO: %w", err))
	}
	steps["ehlo"] = ms(time.Since(t0))
	exts := []string{}
	for _, e := range []string{"STARTTLS", "AUTH", "PIPELINING", "SIZE", "8BITMIME", "SMTPUTF8", "DSN"} {
		if ok, _ := cl.Extension(e); ok {
			exts = append(exts, e)
		}
	}
	data["extensions"] = exts
	canTLS, _ := cl.Extension("STARTTLS")
	wantTLS := cfgBool(c.Config, "starttls", port == "587")
	if wantTLS {
		if !canTLS {
			return runOutput{Result: Result{Status: "failed", Error: "server does not offer STARTTLS", Steps: steps, Data: mustJSON(data)}}
		}
		t0 = time.Now()
		if err := cl.StartTLS(&tls.Config{ServerName: host, InsecureSkipVerify: true}); err != nil {
			return failed(fmt.Errorf("STARTTLS: %w", err))
		}
		steps["starttls"] = ms(time.Since(t0)) // after the greeting and EHLO, unlike a TLS connection made first
		if st, ok := cl.TLSConnectionState(); ok {
			for k, v := range certFacts(st) {
				data[k] = v
			}
			if verify {
				if verr := verifyChain(st, host); verr != nil {
					return runOutput{Result: Result{Status: "failed", Error: "certificate is not trusted: " + verr.Error(), Steps: steps, Data: mustJSON(data)}}
				}
			}
		}
	}
	if user := cfgString(c.Config, "username", ""); user != "" {
		t0 = time.Now()
		if err := cl.Auth(smtp.PlainAuth("", user, cfgString(c.Config, "password", ""), host)); err != nil {
			return runOutput{Result: Result{Status: "failed", Error: "authentication failed: " + err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		steps["auth"] = ms(time.Since(t0))
		data["authenticated"] = true
	}
	if rcpt := cfgString(c.Config, "rcpt_to", ""); rcpt != "" {
		t0 = time.Now()
		from := cfgString(c.Config, "mail_from", "monitor@vantageprobe.invalid")
		expect := cfgString(c.Config, "expect_rcpt", "accept")
		if err := cl.Mail(from); err != nil {
			return runOutput{Result: Result{Status: "failed", Error: "MAIL FROM refused: " + err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		rerr := cl.Rcpt(rcpt)
		_ = cl.Reset()
		steps["rcpt"] = ms(time.Since(t0))
		data["rcpt_accepted"] = rerr == nil
		if expect == "accept" && rerr != nil {
			return runOutput{Result: Result{Status: "failed", Error: "recipient " + rcpt + " rejected: " + rerr.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		if expect == "reject" && rerr == nil {
			return runOutput{Result: Result{Status: "failed", Error: "recipient " + rcpt + " was accepted but should be rejected (open relay?)", Steps: steps, Data: mustJSON(data)}}
		}
	}
	_ = cl.Quit()
	out := runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	if days, ok := data["days_left"].(int); ok {
		if warn := cfgInt(c.Config, "warn_days", 14); days < warn {
			out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("certificate expires in %d days (alert below %d)", days, warn)
		}
	}
	return out
}

// ---- FTP / FTPS: connect, log in, optionally list a folder or fetch a file ----

type ftpConn struct {
	tp   *textproto.Conn
	conn net.Conn
	host string
	tls  *tls.Config
	prot bool // data channel protected (PROT P)
}

func (f *ftpConn) cmd(want int, format string, args ...any) (int, string, error) {
	if err := f.tp.PrintfLine(format, args...); err != nil {
		return 0, "", err
	}
	code, msg, err := f.tp.ReadResponse(want)
	if err != nil {
		var pe *textproto.Error
		if e, ok := err.(*textproto.Error); ok {
			pe = e
			return pe.Code, pe.Msg, err
		}
	}
	return code, msg, err
}

func (f *ftpConn) dataConn(ctx context.Context) (net.Conn, error) {
	var addr string
	if code, msg, err := f.cmd(229, "EPSV"); err == nil && code == 229 {
		i, j := strings.Index(msg, "(|||"), strings.Index(msg, "|)")
		if i < 0 || j < i {
			return nil, fmt.Errorf("bad EPSV reply %q", msg)
		}
		addr = net.JoinHostPort(f.host, msg[i+4:j])
	} else {
		_, msg, err := f.cmd(227, "PASV")
		if err != nil {
			return nil, fmt.Errorf("PASV: %w", err)
		}
		i, j := strings.Index(msg, "("), strings.Index(msg, ")")
		if i < 0 || j < i {
			return nil, fmt.Errorf("bad PASV reply %q", msg)
		}
		p := strings.Split(msg[i+1:j], ",")
		if len(p) != 6 {
			return nil, fmt.Errorf("bad PASV reply %q", msg)
		}
		hi, _ := strconv.Atoi(p[4])
		lo, _ := strconv.Atoi(p[5])
		addr = net.JoinHostPort(f.host, strconv.Itoa(hi*256+lo)) // the control host, not the advertised address: it is often a private one behind NAT
	}
	var d net.Dialer
	dc, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	return dc, nil
}

// protect upgrades a data connection to TLS when the session is protected. It must run after the
// transfer command
// has been sent: servers accept (and start the TLS handshake on) the data connection only then.
func (f *ftpConn) protect(ctx context.Context, dc net.Conn) (net.Conn, error) {
	if !f.prot {
		return dc, nil
	}
	tc := tls.Client(dc, f.tls)
	if err := tc.HandshakeContext(ctx); err != nil {
		dc.Close()
		return nil, fmt.Errorf("data channel TLS: %w", err)
	}
	return tc, nil
}

func runFTP(ctx context.Context, c Check) runOutput {
	mode := cfgString(c.Config, "tls", "none") // none | explicit | implicit
	host, port := hostPort(c.Target, map[bool]string{true: "990", false: "21"}[mode == "implicit"])
	verify := cfgBool(c.Config, "verify", true)
	steps := map[string]int64{}
	data := map[string]any{}
	start := time.Now()
	var d net.Dialer
	raw, di, err := dialTimed(ctx, &d, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(start))
	}
	defer func() { raw.Close() }()
	di.record(steps, start)
	if dl, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(dl)
	}
	tcfg := &tls.Config{ServerName: host, InsecureSkipVerify: true}
	f := &ftpConn{host: host, tls: tcfg}
	check := func(cs tls.ConnectionState) *runOutput {
		for k, v := range certFacts(cs) {
			data[k] = v
		}
		if verify {
			if verr := verifyChain(cs, host); verr != nil {
				o := runOutput{Result: Result{Status: "failed", Error: "certificate is not trusted: " + verr.Error(), Steps: steps, Data: mustJSON(data)}}
				return &o
			}
		}
		return nil
	}
	var conn net.Conn = raw
	if mode == "implicit" {
		t0 := time.Now()
		tc := tls.Client(raw, tcfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			return failed(fmt.Errorf("TLS handshake: %w", err))
		}
		steps["tls"] = ms(time.Since(t0))
		if o := check(tc.ConnectionState()); o != nil {
			return *o
		}
		conn = tc
	}
	f.conn, f.tp = conn, textproto.NewConn(conn)
	t0 := time.Now()
	if _, _, err := f.tp.ReadResponse(220); err != nil {
		return failed(fmt.Errorf("no FTP greeting: %w", err))
	}
	steps["banner"] = ms(time.Since(t0))
	if mode == "explicit" {
		t0 = time.Now()
		if _, _, err := f.cmd(234, "AUTH TLS"); err != nil {
			return failed(fmt.Errorf("server refused AUTH TLS: %w", err))
		}
		tc := tls.Client(conn, tcfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			return failed(fmt.Errorf("TLS handshake: %w", err))
		}
		steps["starttls"] = ms(time.Since(t0)) // after the greeting, unlike a TLS connection made first
		if o := check(tc.ConnectionState()); o != nil {
			return *o
		}
		f.conn, f.tp = tc, textproto.NewConn(tc)
	}
	if mode != "none" {
		if _, _, err := f.cmd(200, "PBSZ 0"); err != nil {
			return failed(fmt.Errorf("PBSZ: %w", err))
		}
		if _, _, err := f.cmd(200, "PROT P"); err != nil {
			return failed(fmt.Errorf("PROT P: %w", err))
		}
		f.prot = true
	}
	user, pass := cfgString(c.Config, "username", "anonymous"), cfgString(c.Config, "password", "vantageprobe@example.com")
	t0 = time.Now()
	code, umsg, err := f.cmd(0, "USER %s", user)
	if err != nil || (code != 331 && code != 230) {
		return runOutput{Result: Result{Status: "failed", Error: fmt.Sprintf("USER refused: %d %s", code, umsg), Steps: steps, Data: mustJSON(data)}}
	}
	if code == 331 {
		if _, _, err := f.cmd(230, "PASS %s", pass); err != nil {
			return runOutput{Result: Result{Status: "failed", Error: "login failed: " + err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
	}
	steps["login"] = ms(time.Since(t0))
	data["logged_in_as"] = user
	if p := cfgString(c.Config, "path", ""); p != "" {
		t0 = time.Now()
		dc, err := f.dataConn(ctx)
		if err != nil {
			return runOutput{Result: Result{Status: "failed", Error: "opening the data connection: " + err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		steps["data_connect"] = ms(time.Since(t0)) // PASV (or EPSV) and the second connection
		t0 = time.Now()
		verb := "LIST"
		if cfgBool(c.Config, "download", false) {
			verb = "RETR"
		}
		if _, _, err := f.cmd(150, "%s %s", verb, p); err != nil {
			dc.Close()
			return runOutput{Result: Result{Status: "failed", Error: verb + " " + p + ": " + err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		dc, err = f.protect(ctx, dc)
		if err != nil {
			return runOutput{Result: Result{Status: "failed", Error: err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		// time to first byte of the listing or file, then the rest of the transfer
		var first [1]byte
		var n int64
		fn, ferr := io.ReadFull(dc, first[:])
		steps["first_byte"] = ms(time.Since(t0))
		n = int64(fn)
		t1 := time.Now()
		if ferr == nil {
			rest, _ := io.Copy(io.Discard, io.LimitReader(dc, 64<<20))
			n += rest
		}
		dc.Close()
		if _, _, err := f.tp.ReadResponse(226); err != nil {
			return runOutput{Result: Result{Status: "failed", Error: "transfer did not complete: " + err.Error(), Steps: steps, Data: mustJSON(data)}}
		}
		steps["transfer"] = ms(time.Since(t1))
		data["bytes"] = n
		if secs := time.Since(t1).Seconds(); secs > 0 && n > 1024 {
			data["throughput_mbps"] = math.Round(float64(n)*8/secs/1e6*100) / 100
		}
		if min := cfgInt(c.Config, "min_bytes", 0); min > 0 && int(n) < min {
			return runOutput{Result: Result{Status: "failed", Error: fmt.Sprintf("%s returned %d bytes, expected at least %d", p, n, min), Steps: steps, Data: mustJSON(data)}}
		}
	}
	_, _, _ = f.cmd(0, "QUIT")
	return runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
}

// ---- SIP: an OPTIONS request over UDP or TCP, the standard "is this SIP server alive" probe ----

func runSIP(ctx context.Context, c Check) runOutput {
	if strings.EqualFold(cfgString(c.Config, "method", "options"), "register") {
		return runSIPRegister(ctx, c)
	}
	host, port := hostPort(c.Target, "5060")
	transport := strings.ToLower(cfgString(c.Config, "transport", "udp"))
	var d net.Dialer
	start := time.Now()
	conn, err := d.DialContext(ctx, transport, net.JoinHostPort(host, port))
	if err != nil {
		return failed(err)
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	rnd := make([]byte, 8)
	_, _ = rand.Read(rnd)
	callID, branch := hex.EncodeToString(rnd)+"@vantageprobe", "z9hG4bK"+hex.EncodeToString(rnd[:4])
	local := conn.LocalAddr().String()
	lh, lp, _ := net.SplitHostPort(local)
	proto := strings.ToUpper(transport)
	req := fmt.Sprintf("OPTIONS sip:%s SIP/2.0\r\nVia: SIP/2.0/%s %s:%s;branch=%s;rport\r\nMax-Forwards: 70\r\nFrom: <sip:monitor@%s>;tag=%s\r\nTo: <sip:%s>\r\nCall-ID: %s\r\nCSeq: 1 OPTIONS\r\nContact: <sip:monitor@%s:%s>\r\nUser-Agent: vantageprobe/%s\r\nAccept: application/sdp\r\nContent-Length: 0\r\n\r\n",
		host, proto, lh, lp, branch, lh, hex.EncodeToString(rnd[:3]), host, callID, lh, lp, version)
	sent := time.Now()
	if _, err := conn.Write([]byte(req)); err != nil {
		return failed(err)
	}
	r := bufio.NewReader(conn)
	tp := textproto.NewReader(r)
	status, err := tp.ReadLine()
	if err != nil {
		return noAnswer("SIP", conn.RemoteAddr().String(), err)
	}
	rtt := time.Since(sent)
	parts := strings.SplitN(status, " ", 3)
	if len(parts) < 2 || !strings.HasPrefix(parts[0], "SIP/2.0") {
		return failed(fmt.Errorf("not a SIP response: %q", status))
	}
	code, _ := strconv.Atoi(parts[1])
	hdr, _ := tp.ReadMIMEHeader()
	data := map[string]any{"status_code": code, "reason": strings.Join(parts[2:], " "), "server": hdr.Get("Server"), "allow": hdr.Get("Allow"), "transport": proto}
	out := runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: map[string]int64{"options": ms(rtt)}, Data: mustJSON(data)}}
	ok := code >= 200 && code < 300
	if cfgBool(c.Config, "any_response", false) {
		ok = code >= 200 // 401/403/404 from a busy proxy still prove it is up
	}
	if want := cfgInt(c.Config, "expect_status", 0); want != 0 {
		ok = code == want
	}
	if !ok {
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("SIP server answered %d %s", code, strings.Join(parts[2:], " "))
	}
	return out
}
