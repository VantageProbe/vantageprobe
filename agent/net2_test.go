package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// ---------------------------------------------------------------- SSH: an in-process server

type sshFake struct {
	addr string
	fp   string
}

func startSSHServer(t *testing.T, accept func(user, pass string, key ssh.PublicKey) bool, exec func(cmd string) (string, int)) sshFake {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(priv)
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
			if accept(c.User(), string(p), nil) {
				return nil, nil
			}
			return nil, fmt.Errorf("denied")
		},
		PublicKeyCallback: func(c ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
			if accept(c.User(), "", k) {
				return nil, nil
			}
			return nil, fmt.Errorf("denied")
		},
		ServerVersion: "SSH-2.0-VantageProbeTest_1.0",
	}
	cfg.AddHostKey(signer)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				sc, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					ch, creqs, err := nc.Accept()
					if err != nil {
						continue
					}
					go func() {
						for r := range creqs {
							if r.Type != "exec" {
								_ = r.Reply(false, nil)
								continue
							}
							cmd := string(r.Payload[4:])
							_ = r.Reply(true, nil)
							out, code := exec(cmd)
							_, _ = io.WriteString(ch, out)
							_, _ = ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, uint32(code)))
							ch.Close()
							return
						}
					}()
				}
			}()
		}
	}()
	sum := sha256.Sum256(signer.PublicKey().Marshal())
	return sshFake{addr: ln.Addr().String(), fp: "SHA256:" + strings.TrimRight(base64.StdEncoding.EncodeToString(sum[:]), "=")}
}

func sshCheck(addr string, cfg map[string]any) Check {
	return Check{Type: "ssh", Target: addr, Config: cfg}
}

func TestSSHReachabilityWithoutCredentials(t *testing.T) {
	s := startSSHServer(t, func(string, string, ssh.PublicKey) bool { return false }, nil)
	o := runSSH(ctx5(t), sshCheck(s.addr, map[string]any{"banner_contains": "VantageProbeTest"}))
	d := decode(t, o)
	if o.Result.Status != "passed" || d["server_version"] != "SSH-2.0-VantageProbeTest_1.0" || d["host_key_sha256"] != s.fp || d["host_key_type"] != "ssh-ed25519" {
		t.Fatalf("%+v %v", o.Result, d)
	}
	if o = runSSH(ctx5(t), sshCheck(s.addr, map[string]any{"banner_contains": "OpenSSH"})); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "banner") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestSSHPasswordLoginCommandAndPinning(t *testing.T) {
	s := startSSHServer(t, func(u, p string, _ ssh.PublicKey) bool { return u == "ops" && p == "s3cret" },
		func(cmd string) (string, int) {
			switch cmd {
			case "uptime":
				return "up 3 days\n", 0
			case "false":
				return "", 1
			}
			return "", 127
		})
	base := map[string]any{"username": "ops", "password": "s3cret", "command": "uptime", "expect_output": "up 3 days"}
	merge := func(extra map[string]any) map[string]any {
		m := map[string]any{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range extra {
			m[k] = v
		}
		return m
	}
	o := runSSH(ctx5(t), sshCheck(s.addr, base))
	d := decode(t, o)
	if o.Result.Status != "passed" || d["exit_code"].(float64) != 0 || !strings.Contains(d["output"].(string), "up 3 days") || o.Result.Steps["command"] < 0 {
		t.Fatalf("%+v %v", o.Result, d)
	}
	for _, tc := range []struct {
		name  string
		extra map[string]any
		want  string
	}{
		{"wrong password", map[string]any{"password": "nope"}, "login refused"},
		{"output not found", map[string]any{"expect_output": "load average"}, "does not contain"},
		{"exit code", map[string]any{"command": "false"}, "exited 1, expected 1"[:9]},
		{"wrong pin", map[string]any{"host_key_sha256": "SHA256:AAAA"}, "host key changed"},
	} {
		o := runSSH(ctx5(t), sshCheck(s.addr, merge(tc.extra)))
		if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, tc.want) {
			t.Errorf("%s: %+v", tc.name, o.Result)
		}
	}
	if o := runSSH(ctx5(t), sshCheck(s.addr, merge(map[string]any{"host_key_sha256": s.fp}))); o.Result.Status != "passed" {
		t.Errorf("correct pin should pass: %+v", o.Result)
	}
	if o := runSSH(ctx5(t), sshCheck(s.addr, merge(map[string]any{"command": "false", "expect_exit": float64(1), "expect_output": ""}))); o.Result.Status != "passed" {
		t.Errorf("expected non-zero exit should pass: %+v", o.Result)
	}
}

func TestSSHPublicKeyLogin(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	sp, _ := ssh.NewPublicKey(pub)
	s := startSSHServer(t, func(u string, _ string, k ssh.PublicKey) bool {
		return u == "deploy" && k != nil && string(k.Marshal()) == string(sp.Marshal())
	}, func(string) (string, int) { return "ok\n", 0 })
	blk, _ := ssh.MarshalPrivateKey(priv, "")
	o := runSSH(ctx5(t), sshCheck(s.addr, map[string]any{"username": "deploy", "private_key": string(pem.EncodeToMemory(blk)), "command": "echo ok", "expect_output": "ok"}))
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	if o = runSSH(ctx5(t), sshCheck(s.addr, map[string]any{"username": "deploy", "private_key": "not a key"})); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "private_key") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestSSHClosedPort(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	if o := runSSH(ctx5(t), sshCheck(addr, nil)); o.Result.Status != "failed" {
		t.Fatalf("%+v", o.Result)
	}
	// something that is not SSH
	l2, _ := net.Listen("tcp", "127.0.0.1:0")
	t.Cleanup(func() { l2.Close() })
	go func() {
		c, err := l2.Accept()
		if err == nil {
			_, _ = io.WriteString(c, "220 smtp.example ESMTP\r\n")
			time.Sleep(200 * time.Millisecond)
			c.Close()
		}
	}()
	if o := runSSH(ctx5(t), sshCheck(l2.Addr().String(), nil)); o.Result.Status != "failed" {
		t.Fatalf("a non-SSH service must fail: %+v", o.Result)
	}
}

// A real OpenSSH server, when one is installed: proves the client works against the implementation
// people actually run.
func TestSSHAgainstRealOpenSSH(t *testing.T) {
	sshd, err := exec.LookPath("sshd")
	if err != nil {
		for _, p := range []string{"/usr/sbin/sshd", "/usr/local/sbin/sshd"} {
			if _, e := os.Stat(p); e == nil {
				sshd, err = p, nil
				break
			}
		}
	}
	if err != nil {
		t.Skip("sshd is not installed")
	}
	u, _ := user.Current()
	dir := t.TempDir()
	hostKey := filepath.Join(dir, "host")
	if out, e := exec.Command("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", hostKey).CombinedOutput(); e != nil {
		t.Skipf("ssh-keygen: %v %s", e, out)
	}
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	sp, _ := ssh.NewPublicKey(pub)
	_ = os.WriteFile(filepath.Join(dir, "authorized_keys"), ssh.MarshalAuthorizedKey(sp), 0o600)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	conf := fmt.Sprintf("Port %d\nListenAddress 127.0.0.1\nHostKey %s\nAuthorizedKeysFile %s\nPidFile %s\nUsePAM no\nPasswordAuthentication no\nPubkeyAuthentication yes\nPermitRootLogin yes\nStrictModes no\nAllowUsers %s\n", port, hostKey, filepath.Join(dir, "authorized_keys"), filepath.Join(dir, "pid"), u.Username)
	cf := filepath.Join(dir, "sshd_config")
	_ = os.WriteFile(cf, []byte(conf), 0o600)
	_ = os.MkdirAll("/run/sshd", 0o755)
	cmd := exec.Command(sshd, "-D", "-e", "-f", cf)
	var logs strings.Builder
	cmd.Stderr = &logs
	if e := cmd.Start(); e != nil {
		t.Skipf("cannot start sshd: %v", e)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	for i := 0; i < 50; i++ {
		if c, e := net.Dial("tcp", addr); e == nil {
			c.Close()
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	blk, _ := ssh.MarshalPrivateKey(priv, "")
	key := string(pem.EncodeToMemory(blk))
	o := runSSH(ctx5(t), sshCheck(addr, map[string]any{"banner_contains": "OpenSSH"}))
	d := decode(t, o)
	if o.Result.Status != "passed" || !strings.HasPrefix(d["server_version"].(string), "SSH-2.0-OpenSSH") || !strings.HasPrefix(d["host_key_sha256"].(string), "SHA256:") {
		t.Fatalf("reachability: %+v %v\n%s", o.Result, d, logs.String())
	}
	o = runSSH(ctx5(t), sshCheck(addr, map[string]any{"username": u.Username, "private_key": key, "command": "echo vantageprobe-$((6*7))", "expect_output": "vantageprobe-42"}))
	if o.Result.Status != "passed" {
		t.Fatalf("login: %+v\n%s", o.Result, logs.String())
	}
	o = runSSH(ctx5(t), sshCheck(addr, map[string]any{"username": u.Username, "private_key": key, "command": "exit 3", "expect_exit": float64(3)}))
	if o.Result.Status != "passed" {
		t.Fatalf("exit code: %+v", o.Result)
	}
	o = runSSH(ctx5(t), sshCheck(addr, map[string]any{"username": "nobody-here", "private_key": key}))
	if o.Result.Status != "failed" {
		t.Fatalf("an unknown user must be refused: %+v", o.Result)
	}
}

// ---------------------------------------------------------------- NTP

type ntpFake struct {
	offset  time.Duration // how far the server's clock is ahead of ours
	stratum byte
	li      byte
	spoof   bool
	delay   time.Duration
	kod     bool
}

func startNTP(t *testing.T, f *ntpFake) string {
	pc, _ := net.ListenPacket("udp", "127.0.0.1:0")
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 128)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil || n < 48 {
				return
			}
			time.Sleep(f.delay) // network delay on the way in: the server's own processing time is not part of the round trip
			recv := time.Now().Add(f.offset)
			r := make([]byte, 48)
			r[0] = f.li<<6 | 4<<3 | 4
			r[1] = f.stratum
			if f.kod {
				r[1] = 0
				copy(r[12:16], "RATE")
			} else if f.stratum == 1 {
				copy(r[12:16], "GPS\x00")
			} else {
				copy(r[12:16], []byte{10, 0, 0, 1})
			}
			if f.spoof {
				putNTPTime(r[24:32], time.Now().Add(-time.Hour))
			} else {
				copy(r[24:32], buf[40:48])
			}
			putNTPTime(r[32:40], recv)
			putNTPTime(r[40:48], time.Now().Add(f.offset))
			_, _ = pc.WriteTo(r, from)
		}
	}()
	return pc.LocalAddr().String()
}

func TestNTPOffsetStratumAndSpoofing(t *testing.T) {
	chk := func(addr string, cfg map[string]any) runOutput {
		return runNTP(ctx5(t), Check{Type: "ntp", Target: addr, Config: cfg})
	}

	good := startNTP(t, &ntpFake{offset: 12 * time.Millisecond, stratum: 2})
	o := chk(good, nil)
	d := decode(t, o)
	if o.Result.Status != "passed" || d["stratum"].(float64) != 2 || d["offset_ms"].(float64) < 8 || d["offset_ms"].(float64) > 16 || d["reference_id"] != "10.0.0.1" {
		t.Fatalf("%+v %v", o.Result, d)
	}
	// the offset is measured correctly in both directions even with a slow server
	slow := startNTP(t, &ntpFake{offset: -300 * time.Millisecond, stratum: 1, delay: 60 * time.Millisecond})
	o = chk(slow, nil)
	d = decode(t, o)
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "offset") || d["offset_ms"].(float64) > -250 || d["offset_ms"].(float64) < -350 || d["reference"] != "GPS" {
		t.Fatalf("%+v %v", o.Result, d)
	}
	if o = chk(slow, map[string]any{"max_offset_ms": float64(500)}); o.Result.Status != "passed" {
		t.Fatalf("a wider tolerance passes: %+v", o.Result)
	}
	if o = chk(slow, map[string]any{"max_offset_ms": float64(500), "max_delay_ms": float64(20)}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "delay") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(startNTP(t, &ntpFake{stratum: 9}), map[string]any{"max_stratum": float64(4)}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "stratum 9") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(startNTP(t, &ntpFake{stratum: 2, li: 3}), nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "not synchronised") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(startNTP(t, &ntpFake{kod: true}), nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "RATE") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(startNTP(t, &ntpFake{stratum: 2, spoof: true}), nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "echo") {
		t.Fatalf("%+v", o.Result)
	}
	dead, _ := net.ListenPacket("udp", "127.0.0.1:0")
	addr := dead.LocalAddr().String()
	dead.Close()
	if o = runNTP(ctx2(t), Check{Type: "ntp", Target: addr}); o.Result.Status != "failed" {
		t.Fatalf("%+v", o.Result)
	}
}

// ---------------------------------------------------------------- WebSocket

func startWS(t *testing.T, onMessage func(string) string, badAccept bool) string {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				br := bufio.NewReader(c)
				var key string
				first, _ := br.ReadString('\n')
				for {
					l, err := br.ReadString('\n')
					if err != nil || strings.TrimSpace(l) == "" {
						break
					}
					if k, v, ok := strings.Cut(l, ":"); ok && strings.EqualFold(k, "Sec-WebSocket-Key") {
						key = strings.TrimSpace(v)
					}
				}
				if !strings.Contains(first, "/chat") || key == "" {
					_, _ = io.WriteString(c, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
					return
				}
				sum := sha1.Sum([]byte(key + wsGUID))
				acc := base64.StdEncoding.EncodeToString(sum[:])
				if badAccept {
					acc = "AAAA"
				}
				_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+acc+"\r\n\r\n")
				// greeting, split in two fragments to exercise reassembly
				_, _ = c.Write([]byte{0x01, 0x05, 'h', 'e', 'l', 'l', 'o'})
				_, _ = c.Write([]byte{0x80, 0x06, ' ', 'w', 'o', 'r', 'l', 'd'})
				_, _ = c.Write([]byte{0x89, 0x00}) // ping
				for {
					msg, _, err := wsRead(br, c)
					if err != nil {
						return
					}
					reply := onMessage(string(msg))
					p := []byte(reply)
					_, _ = c.Write(append([]byte{0x81, byte(len(p))}, p...))
				}
			}()
		}
	}()
	return "ws://" + ln.Addr().String()
}

func TestWebSocketHandshakeEchoAndFailures(t *testing.T) {
	base := startWS(t, func(m string) string { return "echo:" + m }, false)
	chk := func(u string, cfg map[string]any) runOutput {
		return runWebSocket(ctx5(t), Check{Type: "websocket", Target: u, Config: cfg})
	}
	o := chk(base+"/chat", map[string]any{"expect": "hello world"})
	d := decode(t, o)
	if o.Result.Status != "passed" || d["message"] != "hello world" || o.Result.Steps["upgrade"] < 0 {
		t.Fatalf("fragments and ping must be handled: %+v %v", o.Result, d)
	}
	o = chk(base+"/chat", map[string]any{"send": `{"ping":1}`, "expect": "echo:"})
	// the greeting arrives first, so the first message does not contain the echo
	if o.Result.Status != "failed" {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(base+"/nope", nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "404") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(startWS(t, nil, true)+"/chat", nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "Sec-WebSocket-Accept") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk("http://example.com", nil); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "ws://") {
		t.Fatalf("%+v", o.Result)
	}
	if o = chk(base+"/chat", map[string]any{"expect": "never sent"}); o.Result.Status != "failed" {
		t.Fatalf("%+v", o.Result)
	}
}

func ctx2(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	t.Cleanup(cancel)
	return c
}

// Opt-in checks against real servers: WEBSOCKET_TEST_URL (a ws:// echo or greeting server) and
// NTP_TEST_SERVER (host:port of a real NTP daemon).
func TestWebSocketAgainstRealServer(t *testing.T) {
	u := os.Getenv("WEBSOCKET_TEST_URL")
	if u == "" {
		t.Skip("set WEBSOCKET_TEST_URL to a real WebSocket echo server")
	}
	o := runWebSocket(ctx5(t), Check{Type: "websocket", Target: u, Config: map[string]any{"send": "vantageprobe-ping", "expect": "vantageprobe-ping"}})
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	if o = runWebSocket(ctx5(t), Check{Type: "websocket", Target: u, Config: map[string]any{"send": "x", "expect": "never-echoed"}}); o.Result.Status != "failed" {
		t.Fatalf("%+v", o.Result)
	}
}

func TestNTPAgainstRealDaemon(t *testing.T) {
	addr := os.Getenv("NTP_TEST_SERVER")
	if addr == "" {
		t.Skip("set NTP_TEST_SERVER to a real NTP daemon")
	}
	o := runNTP(ctx5(t), Check{Type: "ntp", Target: addr, Config: map[string]any{"max_stratum": float64(15)}})
	d := decode(t, o)
	if o.Result.Status != "passed" || d["stratum"].(float64) < 1 || d["offset_ms"].(float64) > 50 || d["offset_ms"].(float64) < -50 {
		t.Fatalf("%+v %v", o.Result, d)
	}
}
