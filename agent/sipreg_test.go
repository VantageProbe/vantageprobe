package main

import (
	"context"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// RFC 2617 section 3.5: the worked example.
func TestDigestKnownAnswer(t *testing.T) {
	ch := digestChallenge{realm: "testrealm@host.com", nonce: "dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque: "5ccc069c403ebaf9f0171e9517f40e41", algorithm: "MD5", qop: "auth,auth-int"}
	got, err := digestResponse(ch, "Mufasa", "Circle Of Life", "GET", "/dir/index.html", "0a4f113b", 1)
	if err != nil || !strings.Contains(got, `response="6629fae49393a05397450978507c4ef1"`) {
		t.Fatalf("%v %s", err, got)
	}
}

func TestParseDigestChallenge(t *testing.T) {
	ch, ok := parseDigest(`Digest realm="sip.example.com", nonce="abc123", algorithm=SHA-256, qop="auth", opaque="zz"`)
	if !ok || ch.realm != "sip.example.com" || ch.nonce != "abc123" || ch.algorithm != "SHA-256" || ch.qop != "auth" || ch.opaque != "zz" {
		t.Fatalf("%+v", ch)
	}
	if _, ok := parseDigest(`Basic realm="x"`); ok {
		t.Fatal("basic is not digest")
	}
}

// registrar is a small SIP server over UDP: it challenges the first REGISTER, checks the digest on
// the second against the password, and records every request it saw.
func registrar(t *testing.T, password string, algorithm string) (addr string, seen func() []string) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	var mu sync.Mutex
	var log []string
	go func() {
		buf := make([]byte, 4096)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			req := string(buf[:n])
			hdr := func(name string) string {
				for _, l := range strings.Split(req, "\r\n") {
					if strings.HasPrefix(strings.ToLower(l), strings.ToLower(name)+":") {
						return strings.TrimSpace(l[len(name)+1:])
					}
				}
				return ""
			}
			expires := hdr("Expires")
			mu.Lock()
			log = append(log, "REGISTER expires="+expires)
			mu.Unlock()
			reply := func(status string, extra string) {
				r := "SIP/2.0 " + status + "\r\nVia: " + hdr("Via") + "\r\nFrom: " + hdr("From") + "\r\nTo: " + hdr("To") + ";tag=srv\r\nCall-ID: " + hdr("Call-ID") + "\r\nCSeq: " + hdr("CSeq") + "\r\n" + extra + "Content-Length: 0\r\n\r\n"
				_, _ = pc.WriteTo([]byte(r), from)
			}
			auth := hdr("Authorization")
			if auth == "" {
				pc.WriteTo([]byte("SIP/2.0 100 Trying\r\nCall-ID: "+hdr("Call-ID")+"\r\nContent-Length: 0\r\n\r\n"), from)
				reply("401 Unauthorized", `WWW-Authenticate: Digest realm="example.com", nonce="n0nc3", algorithm=`+algorithm+`, qop="auth"`+"\r\n")
				continue
			}
			ch := digestChallenge{realm: "example.com", nonce: "n0nc3", algorithm: algorithm, qop: "auth"}
			cn := between(auth, `cnonce="`, `"`)
			want, _ := digestResponse(ch, "alice", password, "REGISTER", "sip:example.com", cn, 1)
			if between(want, `response="`, `"`) != between(auth, `response="`, `"`) {
				reply("403 Forbidden", "")
				continue
			}
			reply("200 OK", "Expires: "+expires+"\r\n")
		}
	}()
	return pc.LocalAddr().String(), func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), log...)
	}
}

func between(s, a, b string) string {
	i := strings.Index(s, a)
	if i < 0 {
		return ""
	}
	s = s[i+len(a):]
	j := strings.Index(s, b)
	if j < 0 {
		return ""
	}
	return s[:j]
}

func TestSIPRegisterWithDigest(t *testing.T) {
	for _, alg := range []string{"MD5", "SHA-256"} {
		addr, seen := registrar(t, "s3cret", alg)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out := runSIP(ctx, Check{Target: addr, Config: map[string]any{"method": "register", "username": "alice", "password": "s3cret", "domain": "example.com"}})
		cancel()
		if out.Result.Status != "passed" {
			t.Fatalf("%s: %s", alg, out.Result.Error)
		}
		d := string(out.Result.Data)
		if !strings.Contains(d, `"registered":true`) || !strings.Contains(d, `"unregistered":true`) {
			t.Fatalf("%s: %s", alg, d)
		}
		if _, ok := out.Result.Steps["register"]; !ok {
			t.Fatalf("no timings: %v", out.Result.Steps)
		}
		// registered, then removed again with expires 0
		all := seen()
		if last := all[len(all)-1]; last != "REGISTER expires=0" {
			t.Fatalf("%s: last request %q, all %v", alg, last, all)
		}
	}
}

func TestSIPRegisterWrongPasswordAndKeep(t *testing.T) {
	addr, _ := registrar(t, "s3cret", "MD5")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out := runSIP(ctx, Check{Target: addr, Config: map[string]any{"method": "register", "username": "alice", "password": "nope", "domain": "example.com"}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "wrong credentials") {
		t.Fatalf("%+v", out.Result)
	}
	addr, seen := registrar(t, "s3cret", "MD5")
	out = runSIP(ctx, Check{Target: addr, Config: map[string]any{"method": "register", "username": "alice", "password": "s3cret", "domain": "example.com", "keep_registered": true}})
	if out.Result.Status != "passed" || len(seen()) != 2 {
		t.Fatalf("%s %v", out.Result.Error, seen())
	}
	if out := runSIP(ctx, Check{Target: addr, Config: map[string]any{"method": "register"}}); !strings.Contains(out.Result.Error, "username") {
		t.Fatalf("%+v", out.Result)
	}
}
