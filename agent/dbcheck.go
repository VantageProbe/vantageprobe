package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/pbkdf2"
)

// Database checks speak each database's own wire protocol with the standard library only: connect,
// log in, run a query (or PING, or ask for
// the server's status) and report how long each step took. They prove a database accepts logins and
// answers, which is what an application
// needs; they are not a replacement for the database's own monitoring. Credentials come from team
// secrets ({{secret.NAME}}).

func dbTLS(mode, host string) *tls.Config {
	switch strings.ToLower(mode) {
	case "require", "on", "true":
		return &tls.Config{InsecureSkipVerify: true, ServerName: host} //nolint:gosec // "require" encrypts without checking who answers, like sslmode=require
	case "verify", "verify-full":
		return &tls.Config{ServerName: host}
	}
	return nil
}

func dbDial(ctx context.Context, host, port string) (net.Conn, dialInfo, error) {
	var d net.Dialer
	conn, di, err := dialTimed(ctx, &d, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, di, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	return conn, di, nil
}

func dbResult(steps map[string]int64, data map[string]any, expect, got string) runOutput {
	if expect != "" && !strings.Contains(got, expect) {
		data["failed_phase"] = stageQuery
		return runOutput{Result: Result{Status: "failed", Steps: steps, Data: mustJSON(data),
			Error: fmt.Sprintf("the answer %q does not contain %q", trunc(got, 80), expect)}}
	}
	return runOutput{Result: Result{Status: "passed", Steps: steps, Data: mustJSON(data)}}
}

// dbFail is a database check that stopped in a stage (signing in, or the query after it), keeping the timings of the stages that finished.
func dbFail(steps map[string]int64, stage string, err error) runOutput {
	return runOutput{Result: Result{Status: "failed", Error: err.Error(), Steps: steps, Data: mustJSON(map[string]any{"failed_phase": stage})}}
}

func trunc(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// ---------------------------------------------------------------- Redis

func respCmd(args ...string) []byte {
	var b bytes.Buffer
	fmt.Fprintf(&b, "*%d\r\n", len(args))
	for _, a := range args {
		fmt.Fprintf(&b, "$%d\r\n%s\r\n", len(a), a)
	}
	return b.Bytes()
}

func respRead(r *bufio.Reader) (string, error) {
	line, err := r.ReadString('\n')
	if err != nil {
		return "", err
	}
	line = strings.TrimRight(line, "\r\n")
	if line == "" {
		return "", errors.New("empty answer")
	}
	switch line[0] {
	case '+', ':':
		return line[1:], nil
	case '-':
		return "", errors.New(line[1:])
	case '$':
		n, _ := strconv.Atoi(line[1:])
		if n < 0 {
			return "", nil
		}
		buf := make([]byte, n+2)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", err
		}
		return string(buf[:n]), nil
	case '*':
		n, _ := strconv.Atoi(line[1:])
		var parts []string
		for i := 0; i < n; i++ {
			s, err := respRead(r)
			if err != nil {
				return "", err
			}
			parts = append(parts, s)
		}
		return strings.Join(parts, " "), nil
	}
	return "", fmt.Errorf("unexpected answer %q", trunc(line, 40))
}

func runRedis(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "6379")
	steps := map[string]int64{}
	t0 := time.Now()
	raw, di, err := dbDial(ctx, host, port)
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(t0))
	}
	conn := raw
	if cfgTLS := dbTLS(cfgString(c.Config, "tls", ""), host); cfgTLS != nil {
		tc := tls.Client(raw, cfgTLS)
		if err := tc.HandshakeContext(ctx); err != nil {
			raw.Close()
			return failedIn(stageTLS, fmt.Errorf("TLS handshake failed: %w", err))
		}
		conn = tc
	}
	defer conn.Close()
	di.record(steps, t0)
	rd := bufio.NewReader(conn)
	call := func(args ...string) (string, error) {
		if _, err := conn.Write(respCmd(args...)); err != nil {
			return "", err
		}
		return respRead(rd)
	}
	t1 := time.Now()
	if pw := cfgString(c.Config, "password", ""); pw != "" {
		args := []string{"AUTH", pw}
		if u := cfgString(c.Config, "username", ""); u != "" {
			args = []string{"AUTH", u, pw}
		}
		if _, err := call(args...); err != nil {
			return dbFail(steps, stageLogin, fmt.Errorf("login refused: %w", err))
		}
	}
	if db := cfgInt(c.Config, "database", 0); db > 0 {
		if _, err := call("SELECT", strconv.Itoa(db)); err != nil {
			return dbFail(steps, stageLogin, fmt.Errorf("could not select database %d: %w", db, err))
		}
	}
	steps["log in"] = ms(time.Since(t1))
	t2 := time.Now()
	pong, err := call("PING")
	if err != nil {
		return dbFail(steps, stageQuery, fmt.Errorf("PING failed: %w", err))
	}
	steps["ping"] = ms(time.Since(t2))
	data := map[string]any{"ping": pong}
	if info, err := call("INFO"); err == nil {
		for _, l := range strings.Split(info, "\n") {
			k, v, ok := strings.Cut(strings.TrimSpace(l), ":")
			if !ok {
				continue
			}
			switch k {
			case "redis_version", "role", "redis_mode":
				data[k] = v
			case "uptime_in_seconds", "connected_clients", "used_memory", "maxmemory", "connected_slaves":
				if n, err := strconv.ParseInt(v, 10, 64); err == nil {
					data[k] = n
				}
			}
		}
	}
	got := pong
	if cmd := strings.Fields(cfgString(c.Config, "command", "")); len(cmd) > 0 {
		t3 := time.Now()
		reply, err := call(cmd...)
		if err != nil {
			return dbFail(steps, stageQuery, fmt.Errorf("%s failed: %w", cmd[0], err))
		}
		steps["command"] = ms(time.Since(t3))
		data["command"], data["answer"] = strings.Join(cmd, " "), trunc(reply, 200)
		got = reply
	}
	if pong != "PONG" && cfgString(c.Config, "command", "") == "" {
		return dbFail(steps, stageQuery, fmt.Errorf("PING answered %q instead of PONG", pong))
	}
	return dbResult(steps, data, cfgString(c.Config, "expect", ""), got)
}

// ---------------------------------------------------------------- PostgreSQL

func pgSend(w io.Writer, typ byte, body []byte) error {
	buf := make([]byte, 0, len(body)+5)
	if typ != 0 {
		buf = append(buf, typ)
	}
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(body)+4))
	buf = append(buf, body...)
	_, err := w.Write(buf)
	return err
}

func pgRead(r io.Reader) (byte, []byte, error) {
	var h [5]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return 0, nil, err
	}
	n := int(binary.BigEndian.Uint32(h[1:])) - 4
	if n < 0 || n > 8<<20 {
		return 0, nil, errors.New("bad message length")
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return 0, nil, err
	}
	return h[0], body, nil
}

func pgError(body []byte) string {
	var msg, code string
	for len(body) > 1 {
		f := body[0]
		end := bytes.IndexByte(body[1:], 0)
		if end < 0 {
			break
		}
		v := string(body[1 : 1+end])
		body = body[2+end:]
		switch f {
		case 'M':
			msg = v
		case 'C':
			code = v
		}
	}
	if code != "" {
		return fmt.Sprintf("%s (%s)", msg, code)
	}
	return msg
}

func pgScram(conn io.ReadWriter, user, password string, first []byte) error {
	nonceRaw := make([]byte, 18)
	_, _ = rand.Read(nonceRaw)
	nonce := base64.StdEncoding.EncodeToString(nonceRaw)
	bare := "n=" + strings.NewReplacer("=", "=3D", ",", "=2C").Replace(user) + ",r=" + nonce
	init := "n,," + bare
	body := append([]byte("SCRAM-SHA-256\x00"), binary.BigEndian.AppendUint32(nil, uint32(len(init)))...)
	if err := pgSend(conn, 'p', append(body, init...)); err != nil {
		return err
	}
	typ, msg, err := pgRead(conn)
	if err != nil {
		return err
	}
	if typ == 'E' {
		return errors.New(pgError(msg))
	}
	if typ != 'R' || len(msg) < 4 || binary.BigEndian.Uint32(msg) != 11 {
		return errors.New("unexpected answer to the SCRAM start")
	}
	serverFirst := string(msg[4:])
	attrs := map[string]string{}
	for _, p := range strings.Split(serverFirst, ",") {
		if k, v, ok := strings.Cut(p, "="); ok {
			attrs[k] = v
		}
	}
	salt, err := base64.StdEncoding.DecodeString(attrs["s"])
	iter, _ := strconv.Atoi(attrs["i"])
	if err != nil || iter < 1 || iter > 1_000_000 || !strings.HasPrefix(attrs["r"], nonce) {
		return errors.New("the server's SCRAM answer is not valid")
	}
	salted := pbkdf2.Key([]byte(password), salt, iter, 32, sha256.New)
	mac := func(key []byte, data string) []byte {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(data))
		return h.Sum(nil)
	}
	clientKey := mac(salted, "Client Key")
	stored := sha256.Sum256(clientKey)
	withoutProof := "c=biws,r=" + attrs["r"]
	authMsg := bare + "," + serverFirst + "," + withoutProof
	sig := mac(stored[:], authMsg)
	proof := make([]byte, len(clientKey))
	for i := range proof {
		proof[i] = clientKey[i] ^ sig[i]
	}
	if err := pgSend(conn, 'p', []byte(withoutProof+",p="+base64.StdEncoding.EncodeToString(proof))); err != nil {
		return err
	}
	typ, msg, err = pgRead(conn)
	if err != nil {
		return err
	}
	if typ == 'E' {
		return errors.New(pgError(msg))
	}
	if typ != 'R' || len(msg) < 4 || binary.BigEndian.Uint32(msg) != 12 {
		return errors.New("unexpected answer to the SCRAM proof")
	}
	want := base64.StdEncoding.EncodeToString(mac(mac(salted, "Server Key"), authMsg))
	if string(msg[4:]) != "v="+want {
		return errors.New("the server could not prove it knows the password (SCRAM signature mismatch)")
	}
	return nil
}

func runPostgres(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "5432")
	user := cfgString(c.Config, "username", "postgres")
	password := cfgString(c.Config, "password", "")
	dbname := cfgString(c.Config, "database", user)
	query := cfgString(c.Config, "query", "SELECT 1")
	steps := map[string]int64{}
	t0 := time.Now()
	raw, di, err := dbDial(ctx, host, port)
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(t0))
	}
	conn := raw
	defer func() { conn.Close() }()
	if cfg := dbTLS(cfgString(c.Config, "tls", ""), host); cfg != nil {
		if _, err := raw.Write([]byte{0, 0, 0, 8, 4, 210, 22, 47}); err != nil {
			return dbFail(steps, stageTLS, err)
		}
		var ans [1]byte
		if _, err := io.ReadFull(raw, ans[:]); err != nil {
			return dbFail(steps, stageTLS, err)
		}
		if ans[0] != 'S' {
			return dbFail(steps, stageTLS, errors.New("the server does not offer TLS"))
		}
		tc := tls.Client(raw, cfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			return failedIn(stageTLS, fmt.Errorf("TLS handshake failed: %w", err))
		}
		conn = tc
	}
	di.record(steps, t0)
	t1 := time.Now()
	start := binary.BigEndian.AppendUint32(nil, 196608)
	for _, kv := range [][2]string{{"user", user}, {"database", dbname}, {"application_name", "vantageprobe"}} {
		start = append(append(append(start, kv[0]...), 0), append([]byte(kv[1]), 0)...)
	}
	start = append(start, 0)
	if err := pgSend(conn, 0, start); err != nil {
		return dbFail(steps, stageLogin, err)
	}
	params := map[string]string{}
	for {
		typ, body, err := pgRead(conn)
		if err != nil {
			return dbFail(steps, stageLogin, fmt.Errorf("the server closed the connection during login: %w", err))
		}
		switch typ {
		case 'E':
			return dbFail(steps, stageLogin, fmt.Errorf("login refused: %s", pgError(body)))
		case 'R':
			if len(body) < 4 {
				return dbFail(steps, stageLogin, errors.New("bad authentication message"))
			}
			switch binary.BigEndian.Uint32(body) {
			case 0: // ok
			case 3:
				if err := pgSend(conn, 'p', append([]byte(password), 0)); err != nil {
					return dbFail(steps, stageLogin, err)
				}
			case 5:
				if len(body) < 8 {
					return dbFail(steps, stageLogin, errors.New("bad MD5 request"))
				}
				inner := md5.Sum([]byte(password + user))
				outer := md5.Sum(append([]byte(hex.EncodeToString(inner[:])), body[4:8]...))
				if err := pgSend(conn, 'p', append([]byte("md5"+hex.EncodeToString(outer[:])), 0)); err != nil {
					return dbFail(steps, stageLogin, err)
				}
			case 10:
				if err := pgScram(conn, user, password, body[4:]); err != nil {
					return dbFail(steps, stageLogin, fmt.Errorf("login refused: %w", err))
				}
			default:
				return dbFail(steps, stageLogin, fmt.Errorf("the server asks for an authentication method this check does not support (code %d)", binary.BigEndian.Uint32(body)))
			}
		case 'S':
			if k, v, ok := strings.Cut(string(bytes.TrimRight(body, "\x00")), "\x00"); ok {
				params[k] = v
			}
		case 'Z':
			goto ready
		}
	}
ready:
	steps["log in"] = ms(time.Since(t1))
	t2 := time.Now()
	if err := pgSend(conn, 'Q', append([]byte(query), 0)); err != nil {
		return dbFail(steps, stageQuery, err)
	}
	var first string
	gotRow := false
	var qerr string
	for {
		typ, body, err := pgRead(conn)
		if err != nil {
			return dbFail(steps, stageQuery, fmt.Errorf("the query did not finish: %w", err))
		}
		switch typ {
		case 'E':
			qerr = pgError(body)
		case 'D':
			if !gotRow && len(body) >= 6 {
				n := int32(binary.BigEndian.Uint32(body[2:6]))
				if n >= 0 && int(n) <= len(body)-6 {
					first = string(body[6 : 6+n])
				}
				gotRow = true
			}
		case 'Z':
			goto done
		}
	}
done:
	steps["query"] = ms(time.Since(t2))
	_ = pgSend(conn, 'X', nil)
	data := map[string]any{"server_version": params["server_version"], "database": dbname, "user": user, "query": query, "answer": trunc(first, 200)}
	if qerr != "" {
		data["failed_phase"] = stageQuery
		return runOutput{Result: Result{Status: "failed", Error: "the query failed: " + qerr, Steps: steps, Data: mustJSON(data)}}
	}
	return dbResult(steps, data, cfgString(c.Config, "expect", ""), first)
}

// ---------------------------------------------------------------- MySQL and MariaDB

type myConn struct {
	c   net.Conn
	seq byte
}

func (m *myConn) read() ([]byte, error) {
	var h [4]byte
	if _, err := io.ReadFull(m.c, h[:]); err != nil {
		return nil, err
	}
	n := int(h[0]) | int(h[1])<<8 | int(h[2])<<16
	m.seq = h[3] + 1
	b := make([]byte, n)
	_, err := io.ReadFull(m.c, b)
	return b, err
}

func (m *myConn) write(p []byte) error {
	h := []byte{byte(len(p)), byte(len(p) >> 8), byte(len(p) >> 16), m.seq}
	m.seq++
	_, err := m.c.Write(append(h, p...))
	return err
}

func myErr(p []byte) string {
	if len(p) < 3 {
		return "unknown error"
	}
	code := binary.LittleEndian.Uint16(p[1:3])
	msg := p[3:]
	if len(msg) > 6 && msg[0] == '#' {
		msg = msg[6:]
	}
	return fmt.Sprintf("%s (%d)", msg, code)
}

func sha1Sum(parts ...[]byte) []byte {
	h := sha1.New()
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}
func sha256Sum(parts ...[]byte) []byte {
	h := sha256.New()
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}
func xorBytes(a, b []byte) []byte {
	out := make([]byte, len(a))
	for i := range a {
		out[i] = a[i] ^ b[i%len(b)]
	}
	return out
}

// myScramble is the password answer for a plugin and the server's random challenge; empty passwords
// send nothing.
func myScramble(plugin, password string, nonce []byte) []byte {
	if password == "" {
		return nil
	}
	switch plugin {
	case "caching_sha2_password":
		p := sha256Sum([]byte(password))
		return xorBytes(p, sha256Sum(sha256Sum(p), nonce))
	default: // mysql_native_password
		p := sha1Sum([]byte(password))
		return xorBytes(p, sha1Sum(nonce, sha1Sum(p)))
	}
}

func lenencStr(p []byte) (string, []byte, bool) {
	if len(p) == 0 {
		return "", nil, false
	}
	var n int
	switch {
	case p[0] == 0xfb:
		return "", p[1:], true
	case p[0] < 0xfb:
		n, p = int(p[0]), p[1:]
	case p[0] == 0xfc && len(p) >= 3:
		n, p = int(binary.LittleEndian.Uint16(p[1:])), p[3:]
	case p[0] == 0xfd && len(p) >= 4:
		n, p = int(p[1])|int(p[2])<<8|int(p[3])<<16, p[4:]
	default:
		return "", nil, false
	}
	if n > len(p) {
		return "", nil, false
	}
	return string(p[:n]), p[n:], true
}

func runMySQL(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "3306")
	user := cfgString(c.Config, "username", "root")
	password := cfgString(c.Config, "password", "")
	dbname := cfgString(c.Config, "database", "")
	query := cfgString(c.Config, "query", "SELECT 1")
	steps := map[string]int64{}
	t0 := time.Now()
	raw, di, err := dbDial(ctx, host, port)
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(t0))
	}
	m := &myConn{c: raw}
	defer func() { m.c.Close() }()
	hs, err := m.read()
	if err != nil {
		return dbFail(steps, stageLogin, fmt.Errorf("no greeting from the server: %w", err))
	}
	if len(hs) > 0 && hs[0] == 0xff {
		return dbFail(steps, stageLogin, fmt.Errorf("the server refused the connection: %s", myErr(hs)))
	}
	if len(hs) < 1 || hs[0] != 10 {
		return dbFail(steps, stageLogin, errors.New("this does not look like a MySQL or MariaDB server"))
	}
	rest := hs[1:]
	z := bytes.IndexByte(rest, 0)
	if z < 0 || len(rest) < z+1+4+8+1+2+1+2+2+1+10 {
		return dbFail(steps, stageLogin, errors.New("the greeting is too short"))
	}
	version := strings.TrimPrefix(string(rest[:z]), "5.5.5-") // MariaDB announces itself with a compatibility prefix
	rest = rest[z+1+4:]                                       // skip the connection id
	nonce := append([]byte{}, rest[:8]...)
	rest = rest[8+1:] // filler
	caps := uint32(binary.LittleEndian.Uint16(rest[:2]))
	rest = rest[2+1+2:] // charset, status
	caps |= uint32(binary.LittleEndian.Uint16(rest[:2])) << 16
	authLen := int(rest[2])
	rest = rest[2+1+10:]
	plugin := "mysql_native_password"
	if caps&0x8000 != 0 {
		n := authLen - 8
		if n < 13 {
			n = 13
		}
		if n > len(rest) {
			n = len(rest)
		}
		nonce = append(nonce, bytes.TrimRight(rest[:n], "\x00")...)
		rest = rest[n:]
	}
	if caps&0x80000 != 0 {
		if e := bytes.IndexByte(rest, 0); e >= 0 {
			plugin = string(rest[:e])
		} else if len(rest) > 0 {
			plugin = string(rest)
		}
	}
	clientCaps := uint32(0x1 | 0x4 | 0x200 | 0x2000 | 0x8000 | 0x80000) // long password, long flag, protocol 4.1, transactions, secure connection, plugin auth
	if dbname != "" {
		clientCaps |= 0x8
	}
	tlsCfg := dbTLS(cfgString(c.Config, "tls", ""), host)
	if tlsCfg != nil {
		if caps&0x800 == 0 {
			return dbFail(steps, stageTLS, errors.New("the server does not offer TLS"))
		}
		clientCaps |= 0x800
		req := make([]byte, 32)
		binary.LittleEndian.PutUint32(req, clientCaps)
		binary.LittleEndian.PutUint32(req[4:], 1<<24)
		req[8] = 45
		if err := m.write(req); err != nil {
			return dbFail(steps, stageTLS, err)
		}
		tc := tls.Client(raw, tlsCfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			return failedIn(stageTLS, fmt.Errorf("TLS handshake failed: %w", err))
		}
		m.c = tc
	}
	di.record(steps, t0)
	t1 := time.Now()
	resp := make([]byte, 32)
	binary.LittleEndian.PutUint32(resp, clientCaps)
	binary.LittleEndian.PutUint32(resp[4:], 1<<24)
	resp[8] = 45
	resp = append(resp, user...)
	resp = append(resp, 0)
	auth := myScramble(plugin, password, nonce)
	resp = append(append(resp, byte(len(auth))), auth...)
	if dbname != "" {
		resp = append(append(resp, dbname...), 0)
	}
	resp = append(append(resp, plugin...), 0)
	if err := m.write(resp); err != nil {
		return dbFail(steps, stageLogin, err)
	}
	for authed := false; !authed; {
		p, err := m.read()
		if err != nil {
			return dbFail(steps, stageLogin, fmt.Errorf("the server closed the connection during login: %w", err))
		}
		if len(p) == 0 {
			return dbFail(steps, stageLogin, errors.New("empty login answer"))
		}
		switch p[0] {
		case 0x00:
			authed = true
		case 0xff:
			return dbFail(steps, stageLogin, fmt.Errorf("login refused: %s", myErr(p)))
		case 0xfe: // the server wants another plugin
			e := bytes.IndexByte(p[1:], 0)
			if e < 0 {
				return dbFail(steps, stageLogin, errors.New("bad authentication switch"))
			}
			plugin = string(p[1 : 1+e])
			nonce = bytes.TrimRight(p[2+e:], "\x00")
			if plugin != "mysql_native_password" && plugin != "caching_sha2_password" {
				return dbFail(steps, stageLogin, fmt.Errorf("the server asks for the %q login method, which this check does not support (use a user with mysql_native_password or caching_sha2_password)", plugin))
			}
			if err := m.write(myScramble(plugin, password, nonce)); err != nil {
				return dbFail(steps, stageLogin, err)
			}
		case 0x01: // caching_sha2_password progress
			if len(p) < 2 {
				return dbFail(steps, stageLogin, errors.New("bad authentication progress"))
			}
			switch p[1] {
			case 0x03: // fast path accepted; an OK follows
			case 0x04: // the full exchange: the password itself, over TLS or encrypted with the server's key
				if tlsCfg != nil {
					if err := m.write(append([]byte(password), 0)); err != nil {
						return dbFail(steps, stageLogin, err)
					}
					break
				}
				if err := m.write([]byte{0x02}); err != nil {
					return dbFail(steps, stageLogin, err)
				}
				kp, err := m.read()
				if err != nil || len(kp) < 2 || kp[0] != 0x01 {
					return dbFail(steps, stageLogin, errors.New("the server did not send its public key"))
				}
				blk, _ := pem.Decode(kp[1:])
				if blk == nil {
					return dbFail(steps, stageLogin, errors.New("the server's public key could not be read"))
				}
				pub, err := x509.ParsePKIXPublicKey(blk.Bytes)
				rk, ok := pub.(*rsa.PublicKey)
				if err != nil || !ok {
					return dbFail(steps, stageLogin, errors.New("the server's public key is not an RSA key"))
				}
				enc, err := rsa.EncryptOAEP(sha1.New(), rand.Reader, rk, xorBytes(append([]byte(password), 0), nonce), nil)
				if err != nil {
					return dbFail(steps, stageLogin, err)
				}
				if err := m.write(enc); err != nil {
					return dbFail(steps, stageLogin, err)
				}
			}
		default:
			return dbFail(steps, stageLogin, fmt.Errorf("unexpected login answer 0x%02x", p[0]))
		}
	}
	steps["log in"] = ms(time.Since(t1))
	t2 := time.Now()
	m.seq = 0
	if err := m.write(append([]byte{0x03}, query...)); err != nil {
		return dbFail(steps, stageQuery, err)
	}
	p, err := m.read()
	if err != nil {
		return dbFail(steps, stageQuery, fmt.Errorf("the query did not finish: %w", err))
	}
	var first string
	switch p[0] {
	case 0xff:
		return dbFail(steps, stageQuery, fmt.Errorf("the query failed: %s", myErr(p)))
	case 0x00: // a statement with no rows
	default:
		n := int(p[0])
		for i := 0; i < n; i++ { // column definitions
			if _, err := m.read(); err != nil {
				return dbFail(steps, stageQuery, err)
			}
		}
		if _, err := m.read(); err != nil { // EOF after the columns
			return dbFail(steps, stageQuery, err)
		}
		for got := false; ; {
			row, err := m.read()
			if err != nil {
				return dbFail(steps, stageQuery, err)
			}
			if len(row) > 0 && row[0] == 0xfe && len(row) < 9 {
				break
			}
			if len(row) > 0 && row[0] == 0xff {
				return dbFail(steps, stageQuery, fmt.Errorf("the query failed: %s", myErr(row)))
			}
			if !got {
				first, _, _ = lenencStr(row)
				got = true
			}
		}
	}
	steps["query"] = ms(time.Since(t2))
	m.seq = 0
	_ = m.write([]byte{0x01}) // COM_QUIT
	data := map[string]any{"server_version": version, "user": user, "query": query, "answer": trunc(first, 200), "login_method": plugin}
	if dbname != "" {
		data["database"] = dbname
	}
	return dbResult(steps, data, cfgString(c.Config, "expect", ""), first)
}

// ---------------------------------------------------------------- MongoDB

type bsonDoc map[string]any

func bsonEncode(pairs ...any) []byte {
	var b bytes.Buffer
	b.Write([]byte{0, 0, 0, 0})
	for i := 0; i+1 < len(pairs); i += 2 {
		name := pairs[i].(string)
		switch v := pairs[i+1].(type) {
		case float64:
			b.WriteByte(0x01)
			b.WriteString(name + "\x00")
			_ = binary.Write(&b, binary.LittleEndian, math.Float64bits(v))
		case bool:
			b.WriteByte(0x08)
			b.WriteString(name + "\x00")
			if v {
				b.WriteByte(1)
			} else {
				b.WriteByte(0)
			}
		case int32:
			b.WriteByte(0x10)
			b.WriteString(name + "\x00")
			_ = binary.Write(&b, binary.LittleEndian, v)
		case string:
			b.WriteByte(0x02)
			b.WriteString(name + "\x00")
			_ = binary.Write(&b, binary.LittleEndian, int32(len(v)+1))
			b.WriteString(v + "\x00")
		}
	}
	b.WriteByte(0)
	out := b.Bytes()
	binary.LittleEndian.PutUint32(out, uint32(len(out)))
	return out
}

func bsonDecode(p []byte) bsonDoc {
	out := bsonDoc{}
	if len(p) < 5 {
		return out
	}
	p = p[4:]
	for len(p) > 1 {
		t := p[0]
		e := bytes.IndexByte(p[1:], 0)
		if e < 0 {
			return out
		}
		name := string(p[1 : 1+e])
		p = p[2+e:]
		var n int
		switch t {
		case 0x01: // double
			if len(p) < 8 {
				return out
			}
			out[name], n = math.Float64frombits(binary.LittleEndian.Uint64(p)), 8
		case 0x02: // string
			if len(p) < 4 {
				return out
			}
			l := int(binary.LittleEndian.Uint32(p))
			if l < 1 || 4+l > len(p) {
				return out
			}
			out[name], n = string(p[4:4+l-1]), 4+l
		case 0x03, 0x04: // document, array: skipped over
			if len(p) < 4 {
				return out
			}
			n = int(binary.LittleEndian.Uint32(p))
		case 0x08:
			if len(p) < 1 {
				return out
			}
			out[name], n = p[0] == 1, 1
		case 0x09, 0x12:
			n = 8
			if len(p) >= 8 {
				out[name] = int64(binary.LittleEndian.Uint64(p))
			}
		case 0x10:
			n = 4
			if len(p) >= 4 {
				out[name] = int32(binary.LittleEndian.Uint32(p))
			}
		case 0x0a:
			n = 0
		default:
			return out // a type this reader does not need
		}
		if n > len(p) {
			return out
		}
		p = p[n:]
	}
	return out
}

func mongoCommand(conn net.Conn, id int32, db string, pairs ...any) (bsonDoc, error) {
	doc := bsonEncode(append(pairs, "$db", db)...)
	body := append([]byte{0, 0, 0, 0, 0}, doc...) // flag bits, one section of kind 0
	hdr := make([]byte, 16)
	binary.LittleEndian.PutUint32(hdr, uint32(16+len(body)))
	binary.LittleEndian.PutUint32(hdr[4:], uint32(id))
	binary.LittleEndian.PutUint32(hdr[12:], 2013) // OP_MSG
	if _, err := conn.Write(append(hdr, body...)); err != nil {
		return nil, err
	}
	var rh [16]byte
	if _, err := io.ReadFull(conn, rh[:]); err != nil {
		return nil, err
	}
	n := int(binary.LittleEndian.Uint32(rh[:])) - 16
	if n < 5 || n > 16<<20 {
		return nil, errors.New("bad answer length")
	}
	rb := make([]byte, n)
	if _, err := io.ReadFull(conn, rb); err != nil {
		return nil, err
	}
	if binary.LittleEndian.Uint32(rh[12:]) != 2013 || len(rb) < 6 || rb[4] != 0 {
		return nil, errors.New("the server did not answer in the OP_MSG format (MongoDB older than 3.6?)")
	}
	return bsonDecode(rb[5:]), nil
}

func runMongo(ctx context.Context, c Check) runOutput {
	host, port := hostPort(c.Target, "27017")
	steps := map[string]int64{}
	t0 := time.Now()
	raw, di, err := dbDial(ctx, host, port)
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(t0))
	}
	conn := raw
	if cfg := dbTLS(cfgString(c.Config, "tls", ""), host); cfg != nil {
		tc := tls.Client(raw, cfg)
		if err := tc.HandshakeContext(ctx); err != nil {
			raw.Close()
			return failedIn(stageTLS, fmt.Errorf("TLS handshake failed: %w", err))
		}
		conn = tc
	}
	defer conn.Close()
	di.record(steps, t0)
	t1 := time.Now()
	hello, err := mongoCommand(conn, 1, "admin", "hello", int32(1))
	if err != nil {
		return dbFail(steps, stageQuery, fmt.Errorf("the server did not answer hello: %w", err))
	}
	steps["hello"] = ms(time.Since(t1))
	if ok, _ := hello["ok"].(float64); ok != 1 {
		return dbFail(steps, stageQuery, fmt.Errorf("the server refused hello: %v", hello["errmsg"]))
	}
	data := map[string]any{}
	for _, k := range []string{"isWritablePrimary", "secondary", "setName", "msg", "maxWireVersion"} {
		if v, ok := hello[k]; ok {
			data[k] = v
		}
	}
	if hello["msg"] == "isdbgrid" {
		data["role"] = "mongos router"
	} else if w, _ := hello["isWritablePrimary"].(bool); w {
		data["role"] = "primary"
	} else if s, _ := hello["secondary"].(bool); s {
		data["role"] = "secondary"
	}
	if bi, err := mongoCommand(conn, 2, "admin", "buildInfo", int32(1)); err == nil {
		if v, ok := bi["version"].(string); ok {
			data["server_version"] = v
		}
	}
	t2 := time.Now()
	if p, err := mongoCommand(conn, 3, "admin", "ping", int32(1)); err != nil {
		return dbFail(steps, stageQuery, fmt.Errorf("ping failed: %w", err))
	} else if ok, _ := p["ok"].(float64); ok != 1 {
		return dbFail(steps, stageQuery, fmt.Errorf("ping refused: %v", p["errmsg"]))
	}
	steps["ping"] = ms(time.Since(t2))
	return dbResult(steps, data, "", "")
}
