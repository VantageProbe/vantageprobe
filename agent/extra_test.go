package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestHTTPAssertions(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Build", "42")
		w.Write([]byte(`{"status":"healthy","db":{"latency":12},"items":[{"id":7}]}`))
	}))
	defer srv.Close()
	mk := func(as ...map[string]any) Check {
		l := make([]any, len(as))
		for i, a := range as {
			l[i] = a
		}
		return Check{Type: "http", Target: srv.URL, Config: map[string]any{"assertions": l}}
	}
	good := runHTTP(context.Background(), mk(
		map[string]any{"kind": "status", "op": "=", "value": 200},
		map[string]any{"kind": "header", "name": "content-type", "op": "contains", "value": "json"},
		map[string]any{"kind": "json", "name": "$.status", "op": "=", "value": "healthy"},
		map[string]any{"kind": "json", "name": "$.db.latency", "op": "<", "value": 50},
		map[string]any{"kind": "json", "name": "$.items[0].id", "op": "=", "value": 7},
		map[string]any{"kind": "body", "op": "not_contains", "value": "error"},
		map[string]any{"kind": "time", "op": "<", "value": 5000},
	))
	if good.Result.Status != "passed" {
		t.Fatalf("want pass, got %s", good.Result.Error)
	}
	bad := runHTTP(context.Background(), mk(map[string]any{"kind": "json", "name": "$.db.latency", "op": "<", "value": 5}))
	if bad.Result.Status != "failed" || !strings.Contains(bad.Result.Error, "$.db.latency") || !strings.Contains(bad.Result.Error, "got 12") {
		t.Fatalf("got %q", bad.Result.Error)
	}
	missing := runHTTP(context.Background(), mk(map[string]any{"kind": "json", "name": "$.nope", "op": "=", "value": "x"}))
	if missing.Result.Status != "failed" || !strings.Contains(missing.Result.Error, "missing") {
		t.Fatalf("got %q", missing.Result.Error)
	}
}

func TestSSLCheck(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	// The test server's certificate is self-signed: untrusted unless verification is switched off.
	r := runSSL(context.Background(), Check{Target: u.Host, Config: map[string]any{}})
	if r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "not trusted") {
		t.Fatalf("self-signed should be untrusted: %+v", r.Result)
	}
	r = runSSL(context.Background(), Check{Target: u.Host, Config: map[string]any{"verify": "false", "warn_days": float64(7)}})
	if r.Result.Status != "passed" {
		t.Fatalf("want pass: %s", r.Result.Error)
	}
	r = runSSL(context.Background(), Check{Target: u.Host, Config: map[string]any{"verify": "false", "warn_days": float64(100000)}})
	if r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "expires in") {
		t.Fatalf("want expiry warning: %+v", r.Result)
	}
}

func TestBGPCheck(t *testing.T) {
	origin := `[{"asn":64500,"holder":"EXAMPLE-NET"}]`
	announced := "true"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/data/prefix-overview/data.json":
			w.Write([]byte(`{"data":{"announced":` + announced + `,"resource":"203.0.113.0/24","asns":` + origin + `}}`))
		case "/data/routing-status/data.json":
			w.Write([]byte(`{"data":{"visibility":{"v4":{"ris_peers_seeing":90,"total_ris_peers":100}}}}`))
		}
	}))
	defer srv.Close()
	t.Setenv("RIPESTAT_URL", srv.URL)
	c := Check{Target: "203.0.113.0/24", Config: map[string]any{"expected_asn": "64500", "min_visibility": float64(80)}}
	if r := runBGP(context.Background(), c); r.Result.Status != "passed" {
		t.Fatalf("want pass: %s", r.Result.Error)
	}
	c.Config["min_visibility"] = float64(95)
	if r := runBGP(context.Background(), c); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "90%") {
		t.Fatalf("visibility: %+v", r.Result)
	}
	c.Config["min_visibility"] = float64(0)
	origin = `[{"asn":64999,"holder":"EVIL"}]`
	if r := runBGP(context.Background(), c); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "origin changed") {
		t.Fatalf("origin: %+v", r.Result)
	}
	origin = `[{"asn":64500,"holder":"A"},{"asn":64999,"holder":"EVIL"}]`
	if r := runBGP(context.Background(), c); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "possible hijack") {
		t.Fatalf("extra origin: %+v", r.Result)
	}
	announced = "false"
	if r := runBGP(context.Background(), c); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "not announced") {
		t.Fatalf("withdrawn: %+v", r.Result)
	}
}

func TestBGPUpdatesAndPathChanges(t *testing.T) {
	paths := `[{"source_id":"00-1.1.1.1","path":[3333,1103,64500]},{"source_id":"00-2.2.2.2","path":[6447,64500]}]`
	updates := `[{"announcements":3,"withdrawals":1},{"announcements":4,"withdrawals":2}]`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/data/prefix-overview/data.json":
			w.Write([]byte(`{"data":{"announced":true,"resource":"203.0.113.0/24","asns":[{"asn":64500,"holder":"X"}]}}`))
		case "/data/bgp-update-activity/data.json":
			if r.URL.Query().Get("starttime") == "" || r.URL.Query().Get("endtime") == "" {
				w.WriteHeader(400)
				return
			}
			w.Write([]byte(`{"data":{"updates":` + updates + `}}`))
		case "/data/bgp-state/data.json":
			w.Write([]byte(`{"data":{"bgp_state":` + paths + `}}`))
		}
	}))
	defer srv.Close()
	t.Setenv("RIPESTAT_URL", srv.URL)
	c := Check{ID: "bgp-counts", Target: "203.0.113.0/24", Config: map[string]any{"max_updates": float64(10), "max_path_changes": float64(0)}}
	r := runBGP(context.Background(), c)
	if r.Result.Status != "passed" || !strings.Contains(string(r.Result.Data), `"updates_announced":7`) || !strings.Contains(string(r.Result.Data), `"updates_withdrawn":3`) {
		t.Fatalf("counts: %s %s", r.Result.Error, r.Result.Data)
	}
	if strings.Contains(string(r.Result.Data), "path_changes") {
		t.Fatalf("first run has nothing to compare with: %s", r.Result.Data)
	}
	c.Config["max_updates"] = float64(9)
	if r := runBGP(context.Background(), c); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "10 BGP updates") {
		t.Fatalf("too many updates: %+v", r.Result)
	}
	c.Config["max_updates"] = float64(0)
	c.Config["max_path_changes"] = float64(1)
	if r := runBGP(context.Background(), c); r.Result.Status != "passed" || !strings.Contains(string(r.Result.Data), `"path_changes":0`) {
		t.Fatalf("same paths: %s %s", r.Result.Error, r.Result.Data)
	}
	paths = `[{"source_id":"00-1.1.1.1","path":[3333,174,64500]},{"source_id":"00-2.2.2.2","path":[6447,3356,64500]}]`
	if r := runBGP(context.Background(), c); r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "2 of 2 RIS peers changed") {
		t.Fatalf("path change: %+v", r.Result)
	}
}

func TestRetriesRecoverFlakyCheck(t *testing.T) {
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if hits < 3 {
			w.WriteHeader(503)
		}
	}))
	defer srv.Close()
	a := &Agent{}
	j := Job{JobID: 1, Check: Check{Type: "http", Target: srv.URL, Slug: "x", Config: map[string]any{"retries": float64(2), "retry_delay_seconds": float64(0)}}}
	out, used := a.runWithRetries(context.Background(), j)
	if out.Result.Status != "passed" || used != 2 {
		t.Fatalf("want pass on third attempt, got %s after %d retries", out.Result.Status, used)
	}
	if clampInt(99, 0, 5) != 5 || clampInt(-3, 0, 5) != 0 {
		t.Fatal("clamp")
	}
}

func TestACertificateThatEndedHoursAgoIsExpiredNotExpiringInZeroDays(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "old.test"}, NotBefore: time.Now().Add(-48 * time.Hour), NotAfter: time.Now().Add(-12 * time.Hour), IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { _ = c.(*tls.Conn).Handshake(); c.Close() }()
		}
	}()
	r := runSSL(context.Background(), Check{Target: ln.Addr().String(), Config: map[string]any{"verify": "false"}})
	if r.Result.Status != "failed" || !strings.Contains(r.Result.Error, "certificate expired 12 hours ago") {
		t.Fatalf("%q", r.Result.Error)
	}
}

func TestResolversAgreeAsFarAsTheCheckAsks(t *testing.T) {
	a := resolverAnswer{"8.8.8.8", []string{"1.1.1.1", "2.2.2.2"}}
	b := resolverAnswer{"9.9.9.9", []string{"2.2.2.2", "3.3.3.3"}}
	c := resolverAnswer{"1.1.1.1", []string{"6.6.6.6"}}
	if dnsDisagreement([]resolverAnswer{a, a}, "exact") != "" {
		t.Fatal("the same set agrees")
	}
	if dnsDisagreement([]resolverAnswer{a, b}, "exact") == "" {
		t.Fatal("exact: a different set is a disagreement")
	}
	if dnsDisagreement([]resolverAnswer{a, b}, "overlap") != "" {
		t.Fatal("overlap: a round-robin set that shares an address is fine")
	}
	if m := dnsDisagreement([]resolverAnswer{a, c}, "overlap"); m == "" || !strings.Contains(m, "share no answer") {
		t.Fatalf("overlap: a resolver serving something else is caught: %q", m)
	}
	if dnsDisagreement([]resolverAnswer{a, c}, "any") != "" || dnsDisagreement([]resolverAnswer{a}, "exact") != "" {
		t.Fatal("any, and one resolver, cannot disagree")
	}
}
