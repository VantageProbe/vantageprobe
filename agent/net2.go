package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// ---------------------------------------------------------------- SSH

// teeConn records the server's identification line (SSH-2.0-...) as the handshake reads it.
type teeConn struct {
	net.Conn
	first bytes.Buffer
	done  bool
}

func (t *teeConn) Read(p []byte) (int, error) {
	n, err := t.Conn.Read(p)
	if !t.done && n > 0 {
		t.first.Write(p[:n])
		if bytes.IndexByte(t.first.Bytes(), '\n') >= 0 || t.first.Len() > 512 {
			t.done = true
		}
	}
	return n, err
}

func (t *teeConn) banner() string {
	line, _, _ := strings.Cut(t.first.String(), "\n")
	return strings.TrimSpace(line)
}

// runSSH connects, completes the key exchange, optionally pins the host key, optionally logs in
// (password or private key) and
// optionally runs one command and checks its exit status and output. With no username it proves the
// server is up and speaking SSH
// (the handshake reaches authentication) and records the banner and host key.
func runSSH(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "22")
	user := cfgString(c.Config, "username", "")
	password := cfgString(c.Config, "password", "")
	keyPEM := cfgString(c.Config, "private_key", "")
	command := cfgString(c.Config, "command", "")
	expectOut := cfgString(c.Config, "expect_output", "")
	expectExit := cfgInt(c.Config, "expect_exit", 0)
	pin := strings.TrimSpace(cfgString(c.Config, "host_key_sha256", ""))
	banner := cfgString(c.Config, "banner_contains", "")
	steps := map[string]int64{}
	data := map[string]any{}
	finish := func(status, msg string) runOutput {
		return runOutput{Result: Result{Status: status, Error: msg, Steps: steps, Data: mustJSON(data)}}
	}

	start := time.Now()
	var d net.Dialer
	raw, di, err := dialTimed(ctx, &d, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(start))
	}
	defer raw.Close()
	di.record(steps, start)
	if dl, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(dl)
	}
	tee := &teeConn{Conn: raw}

	var gotFP string
	cfg := &ssh.ClientConfig{
		User: user,
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			sum := sha256.Sum256(key.Marshal())
			gotFP = "SHA256:" + strings.TrimRight(base64.StdEncoding.EncodeToString(sum[:]), "=")
			data["host_key_type"], data["host_key_sha256"] = key.Type(), gotFP
			if pin != "" && !strings.EqualFold(strings.TrimPrefix(pin, "SHA256:"), strings.TrimPrefix(gotFP, "SHA256:")) && pin != gotFP {
				return fmt.Errorf("host key %s does not match the pinned %s", gotFP, pin)
			}
			return nil
		},
		Timeout: 0,
	}
	if keyPEM != "" {
		signer, kerr := ssh.ParsePrivateKey([]byte(keyPEM))
		if kerr != nil {
			return failed(fmt.Errorf("private_key is not a usable key: %v", kerr))
		}
		cfg.Auth = append(cfg.Auth, ssh.PublicKeys(signer))
	}
	if password != "" {
		cfg.Auth = append(cfg.Auth, ssh.Password(password))
	}
	if user == "" {
		cfg.User = "vantageprobe"
	}

	hs := time.Now()
	conn, chans, reqs, err := ssh.NewClientConn(tee, net.JoinHostPort(host, port), cfg)
	data["server_version"] = tee.banner()
	steps["handshake"] = ms(time.Since(hs))
	if banner != "" && !strings.Contains(tee.banner(), banner) {
		return finish("failed", fmt.Sprintf("server banner %q does not contain %q", tee.banner(), banner))
	}
	if err != nil {
		// No credentials given: reaching the authentication stage is the success we are after.
		if user == "" && gotFP != "" && strings.Contains(err.Error(), "unable to authenticate") {
			return finish("passed", "")
		}
		if pin != "" && gotFP != "" && strings.Contains(err.Error(), "does not match the pinned") {
			return finish("failed", "host key changed: "+err.Error())
		}
		if strings.Contains(err.Error(), "unable to authenticate") {
			return finish("failed", "login refused for "+cfg.User+": "+err.Error())
		}
		return finish("failed", "ssh: "+err.Error())
	}
	defer conn.Close()
	client := ssh.NewClient(conn, chans, reqs)
	steps["auth"] = ms(time.Since(hs)) - steps["handshake"]
	if steps["auth"] < 0 {
		steps["auth"] = 0
	}
	if command == "" {
		return finish("passed", "")
	}
	sess, err := client.NewSession()
	if err != nil {
		return finish("failed", "could not open a session: "+err.Error())
	}
	defer sess.Close()
	var out limitedBuffer
	sess.Stdout, sess.Stderr = &out, &out
	cs := time.Now()
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	var rerr error
	select {
	case rerr = <-done:
	case <-ctx.Done():
		_ = sess.Close()
		return finish("failed", "command did not finish before the timeout")
	}
	steps["command"] = ms(time.Since(cs))
	code := 0
	if rerr != nil {
		if ee, ok := rerr.(*ssh.ExitError); ok {
			code = ee.ExitStatus()
		} else {
			return finish("failed", "command failed: "+rerr.Error())
		}
	}
	data["exit_code"], data["output"] = code, out.String()
	if code != expectExit {
		return finish("failed", fmt.Sprintf("command exited %d, expected %d", code, expectExit))
	}
	if expectOut != "" && !strings.Contains(out.String(), expectOut) {
		return finish("failed", fmt.Sprintf("command output does not contain %q", expectOut))
	}
	return finish("passed", "")
}

// limitedBuffer keeps the first 4 KiB of command output for the details panel.
type limitedBuffer struct{ b bytes.Buffer }

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if room := 4096 - l.b.Len(); room > 0 {
		if len(p) > room {
			l.b.Write(p[:room])
		} else {
			l.b.Write(p)
		}
	}
	return len(p), nil
}
func (l *limitedBuffer) String() string { return l.b.String() }

// ---------------------------------------------------------------- NTP

const ntpEpoch = 2208988800 // seconds from 1900 to 1970

func ntpTime(b []byte) time.Time {
	sec := binary.BigEndian.Uint32(b[0:4])
	frac := binary.BigEndian.Uint32(b[4:8])
	if sec == 0 && frac == 0 {
		return time.Time{}
	}
	return time.Unix(int64(sec)-ntpEpoch, int64(float64(frac)/(1<<32)*1e9))
}

func putNTPTime(b []byte, t time.Time) {
	sec := uint64(t.Unix()) + ntpEpoch
	frac := uint64(float64(t.Nanosecond()) / 1e9 * (1 << 32))
	binary.BigEndian.PutUint32(b[0:4], uint32(sec))
	binary.BigEndian.PutUint32(b[4:8], uint32(frac))
}

// runNTP asks an NTP server for the time and reports this machine's offset from it, the round-trip
// delay, the server's stratum and
// reference. It fails when the offset or stratum is out of bounds, so it doubles as a "is this
// host's clock right" check.
func runNTP(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "123")
	maxOffset := float64(cfgInt(c.Config, "max_offset_ms", 100))
	maxDelay := float64(cfgInt(c.Config, "max_delay_ms", 0))
	maxStratum := cfgInt(c.Config, "max_stratum", 15)
	steps := map[string]int64{}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "udp", net.JoinHostPort(host, port))
	if err != nil {
		return failed(err)
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	req := make([]byte, 48)
	req[0] = 0<<6 | 4<<3 | 3 // LI 0, version 4, mode 3 (client)
	t1 := time.Now()
	putNTPTime(req[40:48], t1)
	if _, err := conn.Write(req); err != nil {
		return failed(err)
	}
	resp := make([]byte, 128)
	n, err := conn.Read(resp)
	t4 := time.Now()
	if err != nil {
		return noAnswer("NTP", conn.RemoteAddr().String(), err)
	}
	steps["query"] = ms(t4.Sub(t1))
	if n < 48 {
		return failed(fmt.Errorf("short NTP answer (%d bytes)", n))
	}
	mode, version, li := resp[0]&7, (resp[0]>>3)&7, resp[0]>>6
	stratum := int(resp[1])
	if mode != 4 && mode != 5 {
		return failed(fmt.Errorf("unexpected NTP mode %d", mode))
	}
	t2, t3 := ntpTime(resp[32:40]), ntpTime(resp[40:48])
	orig := ntpTime(resp[24:32])
	data := map[string]any{"stratum": stratum, "version": int(version), "leap": int(li)}
	finish := func(status, msg string) runOutput {
		return runOutput{Result: Result{Status: status, Error: msg, Steps: steps, Data: mustJSON(data)}}
	}
	if stratum == 0 {
		return finish("failed", "the server answered with a kiss-o'-death (stratum 0): "+strings.TrimSpace(string(resp[12:16])))
	}
	if !orig.IsZero() && orig.Sub(t1).Abs() > time.Millisecond {
		return finish("failed", "the answer does not echo this query (possible spoofed or stale reply)")
	}
	offset := (t2.Sub(t1) + t3.Sub(t4)) / 2
	delay := t4.Sub(t1) - t3.Sub(t2)
	data["offset_ms"] = float64(offset.Microseconds()) / 1000
	data["delay_ms"] = float64(delay.Microseconds()) / 1000
	if stratum == 1 {
		data["reference"] = strings.TrimRight(string(resp[12:16]), "\x00")
	} else {
		data["reference_id"] = fmt.Sprintf("%d.%d.%d.%d", resp[12], resp[13], resp[14], resp[15])
	}
	var problems []string
	if li == 3 {
		problems = append(problems, "the server's clock is not synchronised (leap indicator 3)")
	}
	if stratum > maxStratum {
		problems = append(problems, fmt.Sprintf("stratum %d is above the allowed %d", stratum, maxStratum))
	}
	if off := float64(offset.Microseconds()) / 1000; off > maxOffset || off < -maxOffset {
		problems = append(problems, fmt.Sprintf("clock offset %.1f ms is outside ±%.0f ms", off, maxOffset))
	}
	if dms := float64(delay.Microseconds()) / 1000; maxDelay > 0 && dms > maxDelay {
		problems = append(problems, fmt.Sprintf("round-trip delay %.1f ms is above %.0f ms", dms, maxDelay))
	}
	if len(problems) > 0 {
		return finish("failed", strings.Join(problems, "; "))
	}
	return finish("passed", "")
}

// ---------------------------------------------------------------- WebSocket

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

func wsWrite(w io.Writer, op byte, payload []byte) error {
	hdr := []byte{0x80 | op}
	switch {
	case len(payload) < 126:
		hdr = append(hdr, 0x80|byte(len(payload)))
	case len(payload) < 65536:
		hdr = append(hdr, 0x80|126, byte(len(payload)>>8), byte(len(payload)))
	default:
		hdr = append(hdr, 0x80|127, 0, 0, 0, 0, byte(len(payload)>>24), byte(len(payload)>>16), byte(len(payload)>>8), byte(len(payload)))
	}
	mask := make([]byte, 4)
	_, _ = rand.Read(mask)
	hdr = append(hdr, mask...)
	masked := make([]byte, len(payload))
	for i, b := range payload {
		masked[i] = b ^ mask[i%4]
	}
	_, err := w.Write(append(hdr, masked...))
	return err
}

// wsRead returns the next complete data message, answering pings and stopping at a close frame.
func wsRead(br *bufio.Reader, w io.Writer) ([]byte, byte, error) {
	var msg []byte
	var first byte
	for {
		h := make([]byte, 2)
		if _, err := io.ReadFull(br, h); err != nil {
			return nil, 0, err
		}
		fin, op, masked, ln := h[0]&0x80 != 0, h[0]&0x0f, h[1]&0x80 != 0, uint64(h[1]&0x7f)
		switch ln {
		case 126:
			e := make([]byte, 2)
			if _, err := io.ReadFull(br, e); err != nil {
				return nil, 0, err
			}
			ln = uint64(binary.BigEndian.Uint16(e))
		case 127:
			e := make([]byte, 8)
			if _, err := io.ReadFull(br, e); err != nil {
				return nil, 0, err
			}
			ln = binary.BigEndian.Uint64(e)
		}
		if ln > 4<<20 {
			return nil, 0, fmt.Errorf("message of %d bytes is too large", ln)
		}
		var mk []byte
		if masked {
			mk = make([]byte, 4)
			if _, err := io.ReadFull(br, mk); err != nil {
				return nil, 0, err
			}
		}
		p := make([]byte, ln)
		if _, err := io.ReadFull(br, p); err != nil {
			return nil, 0, err
		}
		for i := range p {
			if mk != nil {
				p[i] ^= mk[i%4]
			}
		}
		switch op {
		case 0x9:
			_ = wsWrite(w, 0xA, p)
			continue
		case 0xA:
			continue
		case 0x8:
			return nil, 0x8, io.EOF
		case 0x1, 0x2:
			first = op
		}
		msg = append(msg, p...)
		if fin {
			return msg, first, nil
		}
	}
}

// runWebSocket opens a ws:// or wss:// connection (upgrade handshake included), optionally sends a
// message, and optionally waits
// for a reply containing some text.
func runWebSocket(ctx context.Context, c Check) runOutput {
	u, err := url.Parse(c.Target)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" {
		return failed(fmt.Errorf("target must be a ws:// or wss:// URL"))
	}
	secure := u.Scheme == "wss"
	host, port := hostPort(u.Host, map[bool]string{true: "443", false: "80"}[secure])
	send := cfgString(c.Config, "send", "")
	expect := cfgString(c.Config, "expect", "")
	proto := cfgString(c.Config, "subprotocol", "")
	verify := cfgBool(c.Config, "verify", true)
	steps := map[string]int64{}
	data := map[string]any{}
	finish := func(status, msg string) runOutput {
		return runOutput{Result: Result{Status: status, Error: msg, Steps: steps, Data: mustJSON(data)}}
	}

	start := time.Now()
	var d net.Dialer
	raw, di, err := dialTimed(ctx, &d, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(start))
	}
	defer raw.Close()
	di.record(steps, start)
	if dl, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(dl)
	}
	var conn net.Conn = raw
	if secure {
		ts := time.Now()
		tc := tls.Client(raw, &tls.Config{ServerName: host, InsecureSkipVerify: !verify})
		if err := tc.HandshakeContext(ctx); err != nil {
			return failed(fmt.Errorf("TLS: %w", err))
		}
		steps["tls"] = ms(time.Since(ts))
		for k, v := range certFacts(tc.ConnectionState()) {
			data[k] = v
		}
		conn = tc
	}
	keyRaw := make([]byte, 16)
	_, _ = rand.Read(keyRaw)
	key := base64.StdEncoding.EncodeToString(keyRaw)
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}
	hdr := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", path, u.Host, key)
	if proto != "" {
		hdr += "Sec-WebSocket-Protocol: " + proto + "\r\n"
	}
	us := time.Now()
	if _, err := io.WriteString(conn, hdr+"\r\n"); err != nil {
		return failed(err)
	}
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil {
		return failed(fmt.Errorf("no answer to the upgrade request: %w", err))
	}
	fields := strings.Fields(status)
	headers := map[string]string{}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return failed(err)
		}
		line = strings.TrimSpace(line)
		if line == "" {
			break
		}
		if k, v, ok := strings.Cut(line, ":"); ok {
			headers[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
		}
	}
	steps["upgrade"] = ms(time.Since(us))
	if len(fields) < 2 || fields[1] != "101" {
		return finish("failed", "server did not switch protocols: "+strings.TrimSpace(status))
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	if headers["sec-websocket-accept"] != base64.StdEncoding.EncodeToString(sum[:]) {
		return finish("failed", "the server's Sec-WebSocket-Accept is wrong: it is not a WebSocket server")
	}
	if proto != "" {
		data["subprotocol"] = headers["sec-websocket-protocol"]
	}
	if send != "" {
		if err := wsWrite(conn, 0x1, []byte(send)); err != nil {
			return failed(err)
		}
	}
	if expect != "" || send != "" {
		ms0 := time.Now()
		msg, _, err := wsRead(br, conn)
		steps["message"] = ms(time.Since(ms0))
		if err != nil {
			if expect != "" {
				return finish("failed", "no message arrived: "+err.Error())
			}
		} else {
			s := string(msg)
			if len(s) > 1024 {
				s = s[:1024]
			}
			data["message"] = s
			if expect != "" && !strings.Contains(string(msg), expect) {
				return finish("failed", fmt.Sprintf("the message does not contain %q", expect))
			}
		}
	}
	_ = wsWrite(conn, 0x8, []byte{0x03, 0xe8})
	return finish("passed", "")
}
