package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"fmt"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

func testCert(t *testing.T, notAfter time.Time) tls.Certificate {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "mail.test"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter, DNSNames: []string{"mail.test", "127.0.0.1"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func ctx5(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	t.Cleanup(cancel)
	return c
}

func decode(t *testing.T, o runOutput) map[string]any {
	t.Helper()
	m := map[string]any{}
	if len(o.Result.Data) > 0 {
		if err := json.Unmarshal(o.Result.Data, &m); err != nil {
			t.Fatal(err)
		}
	}
	return m
}

// fakeSMTP speaks just enough SMTP: greeting, EHLO (optionally with STARTTLS/AUTH), AUTH PLAIN,
// MAIL, RCPT, RSET, QUIT.
func fakeSMTP(t *testing.T, cert *tls.Certificate, acceptRcpt func(string) bool) string {
	l := listen(t)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				var rw *bufio.ReadWriter
				mk := func(c net.Conn) { rw = bufio.NewReadWriter(bufio.NewReader(c), bufio.NewWriter(c)) }
				say := func(s string) { rw.WriteString(s + "\r\n"); rw.Flush() }
				mk(c)
				say("220 mail.test ESMTP ready")
				for {
					line, err := rw.ReadString('\n')
					if err != nil {
						return
					}
					line = strings.TrimSpace(line)
					up := strings.ToUpper(line)
					switch {
					case strings.HasPrefix(up, "EHLO"):
						rw.WriteString("250-mail.test\r\n")
						if cert != nil {
							if _, isTLS := c.(*tls.Conn); !isTLS {
								rw.WriteString("250-STARTTLS\r\n")
							}
						}
						rw.WriteString("250-AUTH PLAIN\r\n250 8BITMIME\r\n")
						rw.Flush()
					case up == "STARTTLS":
						say("220 go ahead")
						tc := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{*cert}})
						if tc.Handshake() != nil {
							return
						}
						c = tc
						mk(tc)
					case strings.HasPrefix(up, "AUTH PLAIN"):
						if strings.Contains(line, "AHVzZXIAcGFzcw==") { // \0user\0pass
							say("235 ok")
						} else {
							say("535 bad credentials")
						}
					case strings.HasPrefix(up, "MAIL FROM"):
						say("250 ok")
					case strings.HasPrefix(up, "RCPT TO"):
						addr := strings.Trim(line[len("RCPT TO:"):], "<> ")
						if acceptRcpt(addr) {
							say("250 ok")
						} else {
							say("550 no such user")
						}
					case up == "RSET":
						say("250 ok")
					case up == "QUIT":
						say("221 bye")
						return
					default:
						say("502 not implemented")
					}
				}
			}(c)
		}
	}()
	return l.Addr().String()
}

func TestSMTPPlainAndRcpt(t *testing.T) {
	addr := fakeSMTP(t, nil, func(a string) bool { return a == "ok@mail.test" })
	o := runSMTP(ctx5(t), Check{Target: addr, Config: map[string]any{"rcpt_to": "ok@mail.test"}})
	if o.Result.Status != "passed" || decode(t, o)["rcpt_accepted"] != true || o.Result.Steps["rcpt"] < 0 {
		t.Fatalf("%+v %s", o.Result, o.Result.Data)
	}
	o = runSMTP(ctx5(t), Check{Target: addr, Config: map[string]any{"rcpt_to": "nobody@mail.test"}})
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "rejected") {
		t.Fatalf("a rejected recipient should fail: %+v", o.Result)
	}
	o = runSMTP(ctx5(t), Check{Target: addr, Config: map[string]any{"rcpt_to": "nobody@mail.test", "expect_rcpt": "reject"}})
	if o.Result.Status != "passed" {
		t.Fatalf("expected rejection should pass: %+v", o.Result)
	}
	o = runSMTP(ctx5(t), Check{Target: addr, Config: map[string]any{"rcpt_to": "ok@mail.test", "expect_rcpt": "reject"}})
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "open relay") {
		t.Fatalf("an accepted recipient that must be rejected should fail: %+v", o.Result)
	}
}

func TestSMTPStartTLSAuthAndCertDays(t *testing.T) {
	cert := testCert(t, time.Now().Add(5*24*time.Hour))
	addr := fakeSMTP(t, &cert, func(string) bool { return true })
	cfg := map[string]any{"starttls": true, "verify": false, "username": "user", "password": "pass", "warn_days": 14}
	o := runSMTP(ctx5(t), Check{Target: addr, Config: cfg})
	d := decode(t, o)
	_, upgraded := o.Result.Steps["starttls"]
	if d["authenticated"] != true || d["tls_version"] == nil || !upgraded {
		t.Fatalf("%+v %v", o.Result, d)
	}
	if _, plain := o.Result.Steps["tls"]; plain {
		t.Fatalf("an upgrade after the greeting is its own step, not the TLS connection step: %v", o.Result.Steps)
	}
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "expires in") {
		t.Fatalf("a certificate under warn_days should fail: %+v", o.Result)
	}
	cfg["warn_days"] = 2
	if o = runSMTP(ctx5(t), Check{Target: addr, Config: cfg}); o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	cfg["password"] = "wrong"
	if o = runSMTP(ctx5(t), Check{Target: addr, Config: cfg}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "authentication") {
		t.Fatalf("%+v", o.Result)
	}
	cfg["password"], cfg["verify"] = "pass", true
	if o = runSMTP(ctx5(t), Check{Target: addr, Config: cfg}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "not trusted") {
		t.Fatalf("a self-signed certificate must fail verification: %+v", o.Result)
	}
	plain := fakeSMTP(t, nil, func(string) bool { return true })
	if o = runSMTP(ctx5(t), Check{Target: plain, Config: map[string]any{"starttls": true}}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "does not offer STARTTLS") {
		t.Fatalf("%+v", o.Result)
	}
	if o = runSMTP(ctx5(t), Check{Target: "127.0.0.1:1"}); o.Result.Status != "failed" {
		t.Fatal("a closed port must fail")
	}
}

// fakeFTP: USER/PASS, EPSV or PASV, LIST/RETR over a passive data connection, optional explicit TLS
// (AUTH TLS, PBSZ, PROT P).
func fakeFTP(t *testing.T, cert *tls.Certificate, content string, epsv bool) string {
	l := listen(t)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				rw := bufio.NewReadWriter(bufio.NewReader(c), bufio.NewWriter(c))
				say := func(s string) { rw.WriteString(s + "\r\n"); rw.Flush() }
				say("220 ftp ready")
				var dl net.Listener
				prot := false
				for {
					line, err := rw.ReadString('\n')
					if err != nil {
						return
					}
					line = strings.TrimSpace(line)
					up := strings.ToUpper(line)
					switch {
					case up == "AUTH TLS" && cert != nil:
						say("234 TLS")
						tc := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{*cert}})
						if tc.Handshake() != nil {
							return
						}
						c = tc
						rw = bufio.NewReadWriter(bufio.NewReader(tc), bufio.NewWriter(tc))
					case up == "PBSZ 0":
						say("200 ok")
					case up == "PROT P":
						prot = true
						say("200 ok")
					case strings.HasPrefix(up, "USER"):
						if strings.EqualFold(line, "USER bob") {
							say("331 password please")
						} else {
							say("530 unknown user")
						}
					case strings.HasPrefix(up, "PASS"):
						if line == "PASS secret" {
							say("230 logged in")
						} else {
							say("530 login incorrect")
						}
					case up == "EPSV" || up == "PASV":
						if up == "EPSV" && !epsv {
							say("500 no EPSV")
							continue
						}
						dl, _ = net.Listen("tcp", "127.0.0.1:0")
						port := dl.Addr().(*net.TCPAddr).Port
						if up == "EPSV" {
							say(fmt.Sprintf("229 Entering Extended Passive Mode (|||%d|)", port))
						} else {
							say(fmt.Sprintf("227 Entering Passive Mode (10,9,9,9,%d,%d)", port/256, port%256)) // an unreachable private address: the check must use the control host
						}
					case strings.HasPrefix(up, "LIST") || strings.HasPrefix(up, "RETR"):
						say("150 opening")
						dc, err := dl.Accept()
						if err != nil {
							return
						}
						var w net.Conn = dc
						if prot {
							ts := tls.Server(dc, &tls.Config{Certificates: []tls.Certificate{*cert}})
							if ts.Handshake() != nil {
								return
							}
							w = ts
						}
						w.Write([]byte(content))
						w.Close()
						dl.Close()
						say("226 done")
					case up == "QUIT":
						say("221 bye")
						return
					default:
						say("502 nope")
					}
				}
			}(c)
		}
	}()
	return l.Addr().String()
}

func TestFTPLoginListDownloadAndLimits(t *testing.T) {
	for _, epsv := range []bool{true, false} {
		addr := fakeFTP(t, nil, strings.Repeat("x", 500), epsv)
		cfg := map[string]any{"username": "bob", "password": "secret", "path": "/pub"}
		o := runFTP(ctx5(t), Check{Target: addr, Config: cfg})
		if o.Result.Status != "passed" || decode(t, o)["bytes"].(float64) != 500 {
			t.Fatalf("epsv=%v %+v %s", epsv, o.Result, o.Result.Data)
		}
		cfg["download"], cfg["min_bytes"] = true, 1000
		if o = runFTP(ctx5(t), Check{Target: addr, Config: cfg}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "expected at least 1000") {
			t.Fatalf("%+v", o.Result)
		}
		cfg["password"] = "nope"
		if o = runFTP(ctx5(t), Check{Target: addr, Config: cfg}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "login failed") {
			t.Fatalf("%+v", o.Result)
		}
	}
	if o := runFTP(ctx5(t), Check{Target: fakeFTP(t, nil, "", true), Config: map[string]any{"username": "mallory"}}); o.Result.Status != "failed" {
		t.Fatalf("an unknown user must fail: %+v", o.Result)
	}
}

func TestFTPExplicitTLS(t *testing.T) {
	cert := testCert(t, time.Now().Add(90*24*time.Hour))
	addr := fakeFTP(t, &cert, "secure listing", true)
	cfg := map[string]any{"tls": "explicit", "verify": false, "username": "bob", "password": "secret", "path": "/"}
	o := runFTP(ctx5(t), Check{Target: addr, Config: cfg})
	d := decode(t, o)
	if o.Result.Status != "passed" || d["tls_version"] == nil || d["bytes"].(float64) != float64(len("secure listing")) {
		t.Fatalf("%+v %v", o.Result, d)
	}
	cfg["verify"] = true
	if o = runFTP(ctx5(t), Check{Target: addr, Config: cfg}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "not trusted") {
		t.Fatalf("%+v", o.Result)
	}
}

func fakeSIP(t *testing.T, status string) string {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			req := string(buf[:n])
			if !strings.HasPrefix(req, "OPTIONS sip:") {
				continue
			}
			hdr := func(name string) string {
				for _, l := range strings.Split(req, "\r\n") {
					if strings.HasPrefix(strings.ToLower(l), strings.ToLower(name)+":") {
						return l
					}
				}
				return ""
			}
			resp := fmt.Sprintf("SIP/2.0 %s\r\n%s\r\n%s\r\n%s\r\n%s\r\nServer: FakePBX 1.0\r\nAllow: INVITE, ACK, OPTIONS, BYE\r\nContent-Length: 0\r\n\r\n", status, hdr("Via"), hdr("From"), hdr("To"), hdr("Call-ID"))
			pc.WriteTo([]byte(resp), from)
		}
	}()
	return pc.LocalAddr().String()
}

func TestSIPOptions(t *testing.T) {
	ok := fakeSIP(t, "200 OK")
	o := runSIP(ctx5(t), Check{Target: ok, Config: map[string]any{}})
	d := decode(t, o)
	if o.Result.Status != "passed" || d["status_code"].(float64) != 200 || d["server"] != "FakePBX 1.0" || !strings.Contains(d["allow"].(string), "INVITE") {
		t.Fatalf("%+v %v", o.Result, d)
	}
	auth := fakeSIP(t, "401 Unauthorized")
	if o = runSIP(ctx5(t), Check{Target: auth}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "401") {
		t.Fatalf("a 401 is a failure by default: %+v", o.Result)
	}
	if o = runSIP(ctx5(t), Check{Target: auth, Config: map[string]any{"any_response": true}}); o.Result.Status != "passed" {
		t.Fatalf("any_response should accept a 401: %+v", o.Result)
	}
	if o = runSIP(ctx5(t), Check{Target: ok, Config: map[string]any{"expect_status": 404}}); o.Result.Status != "failed" {
		t.Fatalf("%+v", o.Result)
	}
	silent, _ := net.ListenPacket("udp", "127.0.0.1:0")
	defer silent.Close()
	short, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	if o = runSIP(short, Check{Target: silent.LocalAddr().String()}); o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "no SIP answer") {
		t.Fatalf("%+v", o.Result)
	}
}
