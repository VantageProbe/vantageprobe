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
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func resetTrust() {
	caOnce = sync.Once{}
	caPool, caCount, caExtra = nil, 0, nil
	envCAs, cpCAs, trustDir = nil, nil, ""
	subprocessEnvVars = nil
}

// writeCert saves the test server's certificate as PEM, the way an admin would drop a CA into
// EXTRA_CA_CERTS.
func writeCert(t *testing.T, srv *httptest.Server, path string) {
	t.Helper()
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	if err := os.WriteFile(path, pemBytes, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestExtraCATrustedByHTTPAndSSLChecks(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer srv.Close()
	host := strings.TrimPrefix(srv.URL, "https://")

	t.Cleanup(resetTrust)
	t.Setenv("EXTRA_CA_CERTS", "")
	resetTrust()
	out := runHTTP(context.Background(), Check{Target: srv.URL, Config: map[string]any{}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "certificate") {
		t.Fatalf("an unknown CA must be refused by default: %+v", out.Result)
	}
	ssl := runSSL(context.Background(), Check{Target: host, Config: map[string]any{}})
	if ssl.Result.Status == "passed" {
		t.Fatalf("ssl check should flag the untrusted chain: %+v", ssl.Result)
	}

	dir := t.TempDir()
	writeCert(t, srv, filepath.Join(dir, "corp-ca.crt"))
	os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("ignored"), 0o644)
	os.WriteFile(filepath.Join(dir, "broken.pem"), []byte("not a certificate"), 0o644)
	t.Setenv("EXTRA_CA_CERTS", dir) // a folder works, and a broken file does not stop the good one
	resetTrust()
	if out := runHTTP(context.Background(), Check{Target: srv.URL, Config: map[string]any{}}); out.Result.Status != "passed" {
		t.Fatalf("http check should trust the extra CA: %+v", out.Result)
	}
	if out := runAPI(context.Background(), Check{Target: "x", Config: map[string]any{"steps": []any{map[string]any{"name": "s", "method": "GET", "url": srv.URL}}}}); out.Result.Status != "passed" {
		t.Fatalf("api check should trust the extra CA: %+v", out.Result)
	}
	if out := runSSL(context.Background(), Check{Target: host, Config: map[string]any{}}); out.Result.Status != "passed" {
		t.Fatalf("ssl check should accept the chain once the CA is trusted: %+v", out.Result)
	}
	if caCount != 1 {
		t.Fatalf("expected 1 certificate loaded, got %d", caCount)
	}

	// a single file works too, and so does skipping verification per check
	t.Setenv("EXTRA_CA_CERTS", filepath.Join(dir, "corp-ca.crt"))
	resetTrust()
	if out := runHTTP(context.Background(), Check{Target: srv.URL, Config: map[string]any{}}); out.Result.Status != "passed" {
		t.Fatalf("single file: %+v", out.Result)
	}
	t.Setenv("EXTRA_CA_CERTS", "")
	resetTrust()
	if out := runHTTP(context.Background(), Check{Target: srv.URL, Config: map[string]any{"insecure_tls": true}}); out.Result.Status != "passed" {
		t.Fatalf("insecure_tls should skip verification: %+v", out.Result)
	}
}

func TestSetupTrustWritesBundlesForSubprocesses(t *testing.T) {
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()
	dir := t.TempDir()
	writeCert(t, srv, filepath.Join(dir, "ca.pem"))
	t.Cleanup(resetTrust)
	t.Setenv("EXTRA_CA_CERTS", dir)
	t.Setenv("CERTUTIL_BIN", "/nonexistent/certutil")
	resetTrust()
	spool := t.TempDir()
	setupTrust(spool)
	b, err := os.ReadFile(filepath.Join(spool, "ca-extra.pem"))
	if err != nil || len(splitPEM(b)) != 1 {
		t.Fatalf("ca-extra.pem: %v %q", err, b)
	}
	if bundle, _ := os.ReadFile(filepath.Join(spool, "ca-bundle.pem")); len(bundle) < len(b) {
		t.Fatal("combined bundle should hold the extra CA")
	}
	env := strings.Join(subprocessEnv("X=1"), "\n")
	for _, want := range []string{"NODE_EXTRA_CA_CERTS=" + filepath.Join(spool, "ca-extra.pem"), "GIT_SSL_CAINFO=", "SSL_CERT_FILE=", "X=1"} {
		if !strings.Contains(env, want) {
			t.Fatalf("subprocess env lacks %q", want)
		}
	}
	if got := importIntoChrome(b); !strings.Contains(got, "certutil is not installed") {
		t.Fatalf("without certutil it should say so: %q", got)
	}
}

func TestProxyPerCheck(t *testing.T) {
	t.Cleanup(resetTrust)
	resetTrust()
	var mu sync.Mutex
	var seen []string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Method+" "+r.URL.String())
		mu.Unlock()
		w.WriteHeader(204)
	}))
	defer proxy.Close()

	out := runHTTP(context.Background(), Check{Target: "http://app.invalid/health", Config: map[string]any{"proxy": proxy.URL}})
	if out.Result.Status != "passed" {
		t.Fatalf("a check with its own proxy should go through it: %+v", out.Result)
	}
	if len(seen) != 1 || seen[0] != "GET http://app.invalid/health" {
		t.Fatalf("proxy saw %v", seen)
	}
	api := runAPI(context.Background(), Check{Target: "x", Config: map[string]any{"proxy": proxy.URL, "steps": []any{map[string]any{"name": "s", "method": "GET", "url": "http://api.invalid/v1"}}}})
	if api.Result.Status != "passed" || len(seen) != 2 {
		t.Fatalf("api check through proxy: %+v seen=%v", api.Result, seen)
	}

	// "direct" never touches a proxy, even for a name that only the proxy could resolve
	direct := runHTTP(context.Background(), Check{Target: "http://app.invalid/health", Config: map[string]any{"proxy": "direct"}})
	if direct.Result.Status != "failed" || len(seen) != 2 {
		t.Fatalf("direct must not use the proxy: %+v seen=%v", direct.Result, seen)
	}

	for _, bad := range []string{"ftp://p:21", "not a url", "http://", "//host:1"} {
		o := runHTTP(context.Background(), Check{Target: "http://x.invalid/", Config: map[string]any{"proxy": bad}})
		if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "invalid proxy") {
			t.Fatalf("%q should be rejected: %+v", bad, o.Result)
		}
	}
	o := runHTTP(context.Background(), Check{Target: "http://x.invalid/", Config: map[string]any{"proxy": "ftp://user:hunter2@p:21"}})
	if strings.Contains(o.Result.Error, "hunter2") {
		t.Fatalf("password leaked into the error: %s", o.Result.Error)
	}
}

// Go reads HTTP_PROXY once per process, so the environment-variable case runs in a child process.
func TestProxyFromEnvironment(t *testing.T) {
	if os.Getenv("VANTAGEPROBE_TEST_CHILD") == "1" {
		out := runHTTP(context.Background(), Check{Target: "http://app.invalid/via-env", Config: map[string]any{}})
		os.Stdout.WriteString("RESULT " + out.Result.Status + "\n")
		return
	}
	var mu sync.Mutex
	var seen []string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.URL.String())
		mu.Unlock()
		w.WriteHeader(200)
	}))
	defer proxy.Close()
	run := func(env ...string) string {
		cmd := exec.Command(os.Args[0], "-test.run", "^TestProxyFromEnvironment$")
		cmd.Env = append(os.Environ(), append([]string{"VANTAGEPROBE_TEST_CHILD=1"}, env...)...)
		out, _ := cmd.CombinedOutput()
		return string(out)
	}
	if out := run("HTTP_PROXY=" + proxy.URL); !strings.Contains(out, "RESULT passed") || len(seen) != 1 || seen[0] != "http://app.invalid/via-env" {
		t.Fatalf("HTTP_PROXY should be honoured: %q seen=%v", out, seen)
	}
	u, _ := url.Parse(proxy.URL)
	if out := run("HTTP_PROXY="+proxy.URL, "NO_PROXY=app.invalid"); strings.Contains(out, "RESULT passed") || len(seen) != 1 {
		t.Fatalf("NO_PROXY should bypass it: %q seen=%v", out, seen)
	}
	_ = u
}

func TestBrowserNet(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://corp-proxy:3128")
	t.Setenv("NO_PROXY", ".corp.example,localhost")
	p, b, insecure := browserNet(Check{Config: map[string]any{}})
	if p != "http://corp-proxy:3128" || b != ".corp.example,localhost" || insecure {
		t.Fatalf("default: %q %q %v", p, b, insecure)
	}
	p, b, insecure = browserNet(Check{Config: map[string]any{"proxy": "direct", "insecure_tls": true}})
	if p != "" || b != "" || !insecure {
		t.Fatalf("direct + insecure: %q %q %v", p, b, insecure)
	}
	if p, _, _ = browserNet(Check{Config: map[string]any{"proxy": "http://other:8080"}}); p != "http://other:8080" {
		t.Fatalf("custom: %q", p)
	}
}

func TestWriteNetConfig(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("https_proxy", "")
	t.Setenv("http_proxy", "")
	if p, err := writeNetConfig(dir, 1, Check{Config: map[string]any{}}); p != "" || err != nil {
		t.Fatalf("nothing to add must not write a file: %q %v", p, err)
	}
	t.Setenv("NO_PROXY", ".corp.example")
	p, err := writeNetConfig(dir, 7, Check{Config: map[string]any{"proxy": "http://user:p%40ss@proxy.corp:3128", "insecure_tls": true}})
	if err != nil || filepath.Base(p) != ".vantageprobe-net-7.config.ts" {
		t.Fatalf("%q %v", p, err)
	}
	b, _ := os.ReadFile(p)
	src := string(b)
	for _, want := range []string{"from './playwright.config'", `"ignoreHTTPSErrors":true`, `"server":"http://proxy.corp:3128"`, `"username":"user"`, `"password":"p@ss"`, "projects:"} {
		if !strings.Contains(src, want) {
			t.Fatalf("config lacks %s:\n%s", want, src)
		}
	}
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Fatalf("may hold credentials, must be private: %v", st.Mode())
	}
	if strings.Contains(src, "bypass") {
		t.Fatal("a proxy chosen for this check is used for everything; NO_PROXY applies only to the agent's default proxy")
	}
	t.Setenv("HTTPS_PROXY", "http://default-proxy:8080")
	p, err = writeNetConfig(dir, 9, Check{Config: map[string]any{}})
	if b, _ = os.ReadFile(p); err != nil || !strings.Contains(string(b), `"server":"http://default-proxy:8080"`) || !strings.Contains(string(b), `"bypass":".corp.example"`) || strings.Contains(string(b), "ignoreHTTPSErrors") {
		t.Fatalf("default proxy with NO_PROXY: %v\n%s", err, b)
	}
	if _, err := writeNetConfig(dir, 8, Check{Config: map[string]any{"proxy": "http://"}}); err == nil {
		t.Fatal("bad proxy must be refused")
	}
}

func TestSplitPEM(t *testing.T) {
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()
	one := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	two := append(append([]byte("junk\n"), one...), one...)
	two = append(two, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("secret")})...)
	got := splitPEM(two)
	if len(got) != 2 {
		t.Fatalf("expected 2 certificates and the key ignored, got %d", len(got))
	}
	if _, err := x509.ParseCertificate(srv.Certificate().Raw); err != nil {
		t.Fatal(err)
	}
}

// Real Chrome behind a proxy, with a private CA. The site's name only resolves through the proxy
// and its certificate
// is signed by a CA that the machine does not know, which is what a corporate network looks like.
// Opt in with AGENT_TEST_BROWSER_DIR=/path/to/tests (node_modules and monitor-fixture.ts present);
// needs certutil.
func TestBrowserBehindProxyWithPrivateCA(t *testing.T) {
	dir := os.Getenv("AGENT_TEST_BROWSER_DIR")
	if dir == "" {
		t.Skip("set AGENT_TEST_BROWSER_DIR to run the real-browser test")
	}
	if _, err := exec.LookPath("certutil"); err != nil {
		t.Skip("certutil (libnss3-tools) is needed")
	}
	// Chrome reads its trust store from $HOME, so use a throwaway home but keep finding the
	// browsers.
	if os.Getenv("PLAYWRIGHT_BROWSERS_PATH") == "" {
		t.Setenv("PLAYWRIGHT_BROWSERS_PATH", filepath.Join(os.Getenv("HOME"), ".cache", "ms-playwright"))
	}
	t.Setenv("HOME", t.TempDir())
	t.Cleanup(resetTrust)

	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test Corp Root CA"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, caTpl, caTpl, &caKey.PublicKey, caKey)
	caCert, _ := x509.ParseCertificate(caDER)
	leafKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leafTpl := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "app.internal.test"}, DNSNames: []string{"app.internal.test"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	leafDER, _ := x509.CreateCertificate(rand.Reader, leafTpl, caCert, &leafKey.PublicKey, caKey)

	site := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<title>t</title><h1>Hello</h1>"))
	}))
	site.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{leafDER}, PrivateKey: leafKey}}}
	site.StartTLS()
	defer site.Close()
	_, sitePort, _ := net.SplitHostPort(strings.TrimPrefix(site.URL, "https://"))

	// A CONNECT proxy that sends app.internal.test to the local site: the name resolves nowhere
	// else.
	var mu sync.Mutex
	var connects []string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "only CONNECT", 405)
			return
		}
		mu.Lock()
		connects = append(connects, r.Host)
		mu.Unlock()
		up, err := net.Dial("tcp", "127.0.0.1:"+sitePort)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		hj, _ := w.(http.Hijacker)
		conn, _, _ := hj.Hijack()
		conn.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
		go func() { io.Copy(up, conn); up.Close() }()
		go func() { io.Copy(conn, up); conn.Close() }()
	}))
	defer proxy.Close()

	spec := filepath.Join(dir, "net-smoke.spec.ts")
	os.WriteFile(spec, []byte(`import { test, expect } from './monitor-fixture';
test.use({ monitorMeta: { id: 'net-smoke', name: 'net smoke', suite: 'smoke', target: 'x' } });
test('hello over a private CA', async ({ page, monitor }) => {
  await monitor.timed('open', () => page.goto(process.env.MONITOR_BASE_URL!));
  await expect(page.locator('h1')).toHaveText('Hello');
});
`), 0o644)
	defer os.Remove(spec)

	a := newTestAgent(t, "http://unused")
	a.testsDir = dir
	target := "https://app.internal.test:" + sitePort + "/"
	job := func(id int64, cfg map[string]any) runOutput {
		cfg["spec"] = "net-smoke.spec.ts"
		out := a.runBrowser(context.Background(), Job{JobID: id, Check: Check{Slug: "n", Type: "browser", Target: target, Config: cfg}})
		if out.ArtifactPath != "" {
			os.Remove(out.ArtifactPath)
		}
		return out
	}

	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("EXTRA_CA_CERTS", "")
	resetTrust()
	if out := job(201, map[string]any{}); out.Result.Status != "failed" {
		t.Fatalf("without a proxy the name cannot be resolved: %+v", out.Result)
	}
	if out := job(202, map[string]any{"proxy": proxy.URL}); out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "CERT") && !strings.Contains(out.Result.Error, "certificate") {
		t.Fatalf("through the proxy but without the CA it must fail on the certificate: %+v", out.Result)
	}

	// Import the CA the way an admin would: a file in EXTRA_CA_CERTS, picked up at startup.
	caDir := t.TempDir()
	os.WriteFile(filepath.Join(caDir, "corp-root.crt"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0o644)
	t.Setenv("EXTRA_CA_CERTS", caDir)
	resetTrust()
	setupTrust(t.TempDir())
	if out := job(203, map[string]any{"proxy": proxy.URL}); out.Result.Status != "passed" {
		t.Fatalf("proxy + imported CA should pass: %+v", out.Result)
	}
	mu.Lock()
	n := len(connects)
	mu.Unlock()
	if n == 0 || !strings.HasPrefix(connects[0], "app.internal.test:") {
		t.Fatalf("Chrome did not go through the proxy: %v", connects)
	}

	// The agent-wide default: HTTPS_PROXY, no per-check setting.
	t.Setenv("HTTPS_PROXY", proxy.URL)
	if out := job(204, map[string]any{}); out.Result.Status != "passed" {
		t.Fatalf("HTTPS_PROXY should apply to browser checks: %+v", out.Result)
	}
	// "direct" overrides it.
	if out := job(205, map[string]any{"proxy": "direct"}); out.Result.Status != "failed" {
		t.Fatalf("direct must bypass the agent's proxy: %+v", out.Result)
	}
	// Skipping verification works without the CA.
	t.Setenv("EXTRA_CA_CERTS", "")
	resetTrust()
	home := t.TempDir()
	t.Setenv("HOME", home) // a store that has never seen the CA
	if out := job(206, map[string]any{"proxy": proxy.URL, "insecure_tls": true}); out.Result.Status != "passed" {
		t.Fatalf("insecure_tls + proxy should pass without the CA: %+v", out.Result)
	}
	if _, err := os.Stat(filepath.Join(dir, ".vantageprobe-net-206.config.ts")); err == nil {
		t.Fatal("the generated config must be removed after the run")
	}
}

// A device profile is applied through the generated config, without needing a proxy or TLS option.
func TestWriteNetConfigDevice(t *testing.T) {
	dir := t.TempDir()
	p, err := writeNetConfig(dir, 21, Check{Config: map[string]any{"device": "iPhone 13"}})
	if err != nil || p == "" {
		t.Fatalf("path %q err %v", p, err)
	}
	b, _ := os.ReadFile(p)
	s := string(b)
	for _, want := range []string{"import { devices } from '@playwright/test'", `devices as any)["iPhone 13"]`, "delete dev.defaultBrowserType"} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q in\n%s", want, s)
		}
	}
	// combined with a proxy: both apply, and the proxy settings win over the device's
	p, _ = writeNetConfig(dir, 22, Check{Config: map[string]any{"device": "Pixel 5", "proxy": "http://proxy.corp:3128"}})
	b, _ = os.ReadFile(p)
	if !strings.Contains(string(b), `"proxy":{"server":"http://proxy.corp:3128"}`) || !strings.Contains(string(b), "Pixel 5") {
		t.Fatalf("combined config wrong:\n%s", b)
	}
}

func TestWriteNetConfigProxySignIn(t *testing.T) {
	dir := t.TempDir()
	for _, k := range []string{"HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY"} {
		t.Setenv(k, "")
	}
	read := func(id int64, cfg map[string]any) string {
		t.Helper()
		p, err := writeNetConfig(dir, id, Check{Config: cfg})
		if err != nil || p == "" {
			t.Fatalf("%q %v", p, err)
		}
		b, _ := os.ReadFile(p)
		return string(b)
	}
	// a proxy named without a password gets the one from Proxy sign-in
	src := read(1, map[string]any{"proxy": "http://proxy.corp:3128", "pw_proxy_auth": "corp:pp-456"})
	for _, want := range []string{`"server":"http://proxy.corp:3128"`, `"username":"corp"`, `"password":"pp-456"`} {
		if !strings.Contains(src, want) {
			t.Fatalf("explicit proxy lacks %s:\n%s", want, src)
		}
	}
	// the agent's own proxy, too
	t.Setenv("HTTPS_PROXY", "http://default-proxy:8080")
	if src = read(2, map[string]any{"pw_proxy_auth": "corp:pp-456"}); !strings.Contains(src, `"username":"corp"`) {
		t.Fatalf("default proxy without the sign-in:\n%s", src)
	}
	t.Setenv("HTTPS_PROXY", "")
	// a PAC file: a placeholder launch proxy carries the sign-in to whichever proxy the file picks
	src = read(3, map[string]any{"pw_proxy_pac": "http://wpad.corp/proxy.pac", "pw_proxy_auth": "corp:pp-456"})
	for _, want := range []string{"--proxy-pac-url=http://wpad.corp/proxy.pac", `const signIn: any = {"password":"pp-456","server":"http://127.0.0.1:9","username":"corp"}`, "proxy: signIn"} {
		if !strings.Contains(src, want) {
			t.Fatalf("PAC file lacks %s:\n%s", want, src)
		}
	}
	// a secret that was not filled in is never sent as a password
	src = read(4, map[string]any{"pw_proxy_pac": "http://wpad.corp/proxy.pac", "pw_proxy_auth": "corp:{{secret.PROXY_PW}}"})
	if !strings.Contains(src, "const signIn: any = null;") || strings.Contains(src, "PROXY_PW") {
		t.Fatalf("an unresolved secret reached the config:\n%s", src)
	}
}

func TestDirectMeansDirectForBrowserChecks(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://agent-proxy:3128")
	t.Setenv("https_proxy", "")
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("http_proxy", "")
	// the browser settings' own word for it counts as much as the one under Connection
	for _, cfg := range []map[string]any{{"pw_proxy": "direct"}, {"proxy": "direct"}} {
		c := Check{Type: "browser", Target: "https://example.com", Config: cfg}
		if p, _, _ := browserNet(c); p != "" {
			t.Fatalf("%v: went through %q", cfg, p)
		}
		if effectiveProxy(c) != nil {
			t.Fatalf("%v: measured a proxy it does not use", cfg)
		}
		out := withProxyMetrics(c, runOutput{})
		if strings.Contains(string(out.Result.Data), "agent-proxy") {
			t.Fatalf("%v: reported the agent's proxy: %s", cfg, out.Result.Data)
		}
		dir := t.TempDir()
		path, err := writeNetConfig(dir, 1, c)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(path)
		if !strings.Contains(string(b), "--no-proxy-server") || strings.Contains(string(b), "agent-proxy") {
			t.Fatalf("%v: the browser may still pick up the machine's proxy:\n%s", cfg, b)
		}
	}
	// a plain check keeps pw_proxy meaning nothing
	if got := proxyChoice(Check{Type: "http", Config: map[string]any{"pw_proxy": "direct"}}); got != "" {
		t.Fatalf("http check read a browser setting: %q", got)
	}
}
