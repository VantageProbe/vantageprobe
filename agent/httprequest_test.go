package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func httpCheck(target string, cfg map[string]any) Check {
	return Check{Slug: "req", Type: "http", Target: target, Config: cfg}
}

func TestHTTPCheckSendsHeadersBodyAndBasicSignIn(t *testing.T) {
	var got struct{ method, ctype, tenant, ua, body, user, pass string }
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		u, p, _ := r.BasicAuth()
		got.method, got.ctype, got.tenant, got.ua, got.body, got.user, got.pass = r.Method, r.Header.Get("Content-Type"), r.Header.Get("X-Tenant"), r.Header.Get("User-Agent"), string(b), u, p
		w.WriteHeader(201)
	}))
	defer srv.Close()
	out := runHTTP(context.Background(), httpCheck(srv.URL, map[string]any{
		"method": "POST", "body": `{"ping":true}`, "body_type": "json",
		"headers":   map[string]any{"X-Tenant": "acme", "User-Agent": "probe/1"},
		"http_auth": "basic", "http_user": "ana", "http_password": "s3cret",
		"expect_status": "200-299",
	}))
	if out.Result.Status != "passed" {
		t.Fatalf("status %s: %s", out.Result.Status, out.Result.Error)
	}
	if got.method != "POST" || got.ctype != "application/json" || got.tenant != "acme" || got.ua != "probe/1" || got.body != `{"ping":true}` || got.user != "ana" || got.pass != "s3cret" {
		t.Fatalf("the server saw %+v", got)
	}
}

func TestHTTPCheckRefusesASecretItWasNotGiven(t *testing.T) {
	hit := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = true }))
	defer srv.Close()
	out := runHTTP(context.Background(), httpCheck(srv.URL, map[string]any{"http_auth": "bearer", "http_token": "{{secret.API_TOKEN}}"}))
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "secret.API_TOKEN") || hit {
		t.Fatalf("got %s %q (request sent: %v)", out.Result.Status, out.Result.Error, hit)
	}
	out = runHTTP(context.Background(), httpCheck(srv.URL, map[string]any{"headers": map[string]any{"Authorization": "Bearer {{secret.X}}"}}))
	if out.Result.Status != "failed" || hit {
		t.Fatalf("a header with an unfilled secret was sent: %s", out.Result.Error)
	}
}

func TestHTTPCheckOAuthClientCredentialsIsFetchedOnceAndReused(t *testing.T) {
	var issued atomic.Int32
	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, secret, _ := r.BasicAuth()
		_ = r.ParseForm()
		if id != "orders-monitor" || secret != "cs" || r.Form.Get("grant_type") != "client_credentials" || r.Form.Get("scope") != "orders.read" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":"invalid_client","error_description":"unknown client"}`)
			return
		}
		issued.Add(1)
		fmt.Fprint(w, `{"access_token":"tok-1","token_type":"Bearer","expires_in":3600}`)
	}))
	defer idp.Close()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok-1" {
			w.WriteHeader(401)
		}
	}))
	defer api.Close()
	cfg := map[string]any{"http_auth": "oauth2", "oauth_token_url": idp.URL + "/token", "oauth_client_id": "orders-monitor", "oauth_client_secret": "cs", "oauth_scope": "orders.read"}
	for i := 0; i < 3; i++ {
		if out := runHTTP(context.Background(), httpCheck(api.URL, cfg)); out.Result.Status != "passed" {
			t.Fatalf("run %d: %s", i, out.Result.Error)
		}
	}
	if issued.Load() != 1 {
		t.Fatalf("the token was fetched %d times, not reused", issued.Load())
	}
	cfg["oauth_client_secret"] = "wrong"
	out := runHTTP(context.Background(), httpCheck(api.URL, cfg))
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "invalid_client: unknown client") {
		t.Fatalf("a refused client: %s %q", out.Result.Status, out.Result.Error)
	}
}

func TestHTTPCheckCanCheckTheRedirectItself(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/old" {
			http.Redirect(w, r, "/new", http.StatusMovedPermanently)
			return
		}
		w.WriteHeader(500)
	}))
	defer srv.Close()
	if out := runHTTP(context.Background(), httpCheck(srv.URL+"/old", map[string]any{"follow_redirects": false, "expect_status": float64(301)})); out.Result.Status != "passed" {
		t.Fatalf("not followed: %s", out.Result.Error)
	}
	if out := runHTTP(context.Background(), httpCheck(srv.URL+"/old", map[string]any{})); out.Result.Status != "failed" {
		t.Fatal("followed, the page it points at answers 500")
	}
}

func TestStatusRule(t *testing.T) {
	for _, c := range []struct {
		v    any
		code int
		ok   bool
	}{{float64(200), 200, true}, {float64(200), 204, false}, {"200-299, 301", 204, true}, {"200-299,301", 301, true}, {"200-299,301", 302, false}, {"404", 404, true}} {
		m, _, err := statusRule(c.v)
		if err != nil || m(c.code) != c.ok {
			t.Errorf("%v with %d: %v %v", c.v, c.code, err, err == nil && m(c.code))
		}
	}
	if m, _, _ := statusRule(nil); m != nil {
		t.Error("no rule means anything below 400")
	}
	if _, _, err := statusRule("300-200"); err == nil {
		t.Error("a backwards range is not a range")
	}
}

func TestHTTPCheckConnectsToAFixedAddressAndOneIPVersion(t *testing.T) {
	var host string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { host = r.Host }))
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]
	// a name that does not resolve anywhere: the connection goes to the fixed address, and the request still names the site
	target := "http://shop.invalid:" + port + "/"
	out := runHTTP(context.Background(), httpCheck(target, map[string]any{"resolve": "127.0.0.1", "ip_version": "4"}))
	if out.Result.Status != "passed" || host != "shop.invalid:"+port {
		t.Fatalf("got %s %q, Host %q", out.Result.Status, out.Result.Error, host)
	}
	out = runHTTP(context.Background(), httpCheck(target, map[string]any{"resolve": "127.0.0.1", "ip_version": "6"}))
	if out.Result.Status != "failed" {
		t.Fatal("an IPv4 address cannot be reached over IPv6 only")
	}
}

// selfSigned makes a certificate and its key as PEM, for one side of a mutual TLS test.
func selfSigned(t *testing.T, cn string, client bool) (certPEM, keyPEM string, cert tls.Certificate) {
	t.Helper()
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	use := x509.ExtKeyUsageServerAuth
	if client {
		use = x509.ExtKeyUsageClientAuth
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: cn}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{use}, KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	kd, _ := x509.MarshalECPrivateKey(k)
	certPEM = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	keyPEM = string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kd}))
	cert, err = tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		t.Fatal(err)
	}
	return
}

func TestHTTPCheckPresentsAClientCertificate(t *testing.T) {
	certPEM, keyPEM, _ := selfSigned(t, "monitor", true)
	var seen string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(r.TLS.PeerCertificates) > 0 {
			seen = r.TLS.PeerCertificates[0].Subject.CommonName
		}
	}))
	srv.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert, MinVersion: tls.VersionTLS12}
	srv.StartTLS()
	defer srv.Close()
	base := map[string]any{"insecure_tls": true}
	if out := runHTTP(context.Background(), httpCheck(srv.URL, base)); out.Result.Status != "failed" {
		t.Fatal("the server requires a client certificate: without one the check fails")
	}
	cfg := map[string]any{"insecure_tls": true, "client_cert": certPEM, "client_key": keyPEM, "tls_min": "1.3"}
	if out := runHTTP(context.Background(), httpCheck(srv.URL, cfg)); out.Result.Status != "passed" || seen != "monitor" {
		t.Fatalf("with the certificate: %s %q, server saw %q", out.Result.Status, out.Result.Error, seen)
	}
	cfg["client_key"] = "not a key"
	if out := runHTTP(context.Background(), httpCheck(srv.URL, cfg)); out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "client certificate could not be used") {
		t.Fatalf("a broken key: %q", out.Result.Error)
	}
}

func TestAPICheckSignsEveryStepThatHasNoAuthorizationOfItsOwn(t *testing.T) {
	var seen []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.URL.Path+" "+r.Header.Get("Authorization"))
	}))
	defer api.Close()
	c := Check{Type: "api", Target: api.URL, Config: map[string]any{
		"http_auth": "bearer", "http_token": "tok-9",
		"steps": []any{
			map[string]any{"name": "list", "url": api.URL + "/orders"},
			map[string]any{"name": "own", "url": api.URL + "/legacy", "headers": map[string]any{"Authorization": "Basic b3duOnBhc3M="}},
		},
	}}
	if out := runAPI(context.Background(), c); out.Result.Status != "passed" {
		t.Fatalf("%s", out.Result.Error)
	}
	if len(seen) != 2 || seen[0] != "/orders Bearer tok-9" || seen[1] != "/legacy Basic b3duOnBhc3M=" {
		t.Fatalf("requests %q", seen)
	}
	c.Config["http_token"] = "{{secret.ORDERS_TOKEN}}"
	out := runAPI(context.Background(), c)
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "Sign-in") {
		t.Fatalf("an unfilled token: %s %q", out.Result.Status, out.Result.Error)
	}
}
