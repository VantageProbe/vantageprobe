package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A check that talks to a local server directly, whatever proxy the machine running the tests has.
func directCheck(target string, extra map[string]any) Check {
	cfg := map[string]any{"proxy": "direct"}
	for k, v := range extra {
		cfg[k] = v
	}
	return Check{Type: "http", Target: target, Config: cfg}
}

type exchangeData struct {
	Status      int    `json:"status_code"`
	StatusText  string `json:"status_text"`
	Proto       string `json:"proto"`
	Remote      string `json:"remote_addr"`
	FailedPhase string `json:"failed_phase"`
	Request     struct {
		Headers map[string]string `json:"headers"`
	} `json:"request"`
	Response struct {
		Headers   map[string]string `json:"headers"`
		Body      string            `json:"body"`
		BodyBytes int               `json:"body_bytes"`
	} `json:"response"`
}

func runDirect(t *testing.T, target string, timeout time.Duration, extra map[string]any) (runOutput, exchangeData) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out := runHTTP(ctx, directCheck(target, extra))
	var d exchangeData
	_ = json.Unmarshal(out.Result.Data, &d)
	return out, d
}

func TestAnHTTPNotFoundKeepsHowTheServerAnswered(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Server", "edge-1")
		w.Header().Set("Via", "1.1 front")
		w.Header().Set("Set-Cookie", "session=abc123")
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(404)
		_, _ = w.Write([]byte("<h1>No such page</h1>"))
	}))
	defer srv.Close()
	out, d := runDirect(t, srv.URL+"/missing", 5*time.Second, nil)
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "404") {
		t.Fatalf("a 404 fails the run: %+v", out.Result)
	}
	if d.StatusText != "404 Not Found" || d.Proto != "HTTP/1.1" || d.Remote == "" {
		t.Fatalf("status, protocol and the address that answered: %+v", d)
	}
	if d.Response.Headers["Server"] != "edge-1" || d.Response.Headers["Via"] != "1.1 front" {
		t.Fatalf("who answered: %+v", d.Response.Headers)
	}
	if d.Response.Headers["Set-Cookie"] != "[redacted]" {
		t.Fatalf("a cookie is not kept: %+v", d.Response.Headers)
	}
	if !strings.Contains(d.Response.Body, "No such page") || d.Response.BodyBytes == 0 {
		t.Fatalf("a failing answer keeps the start of its body: %+v", d.Response)
	}
	if d.Request.Headers["User-Agent"] == "" || d.Request.Headers["Host"] == "" {
		t.Fatalf("how the request was sent: %+v", d.Request.Headers)
	}
}

func TestAPassingAnswerKeepsItsHeadersButNotItsBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("all is well"))
	}))
	defer srv.Close()
	out, d := runDirect(t, srv.URL, 5*time.Second, nil)
	if out.Result.Status != "passed" {
		t.Fatalf("%+v", out.Result)
	}
	if d.Response.Headers["Content-Type"] != "text/plain" || d.Response.BodyBytes != len("all is well") {
		t.Fatalf("headers and size are kept: %+v", d.Response)
	}
	if d.Response.Body != "" {
		t.Fatalf("a passing run does not keep its body: %q", d.Response.Body)
	}
}

func TestATimeoutWaitingForTheServerSaysSoAndWhereItGot(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(2 * time.Second) }))
	defer srv.Close()
	out, d := runDirect(t, srv.URL, 400*time.Millisecond, nil)
	if out.Result.Status != "failed" || d.FailedPhase != stageWait || !strings.Contains(out.Result.Error, "nothing came back for") {
		t.Fatalf("stopped waiting for the first byte: %q %+v", out.Result.Error, d)
	}
	if d.Remote == "" || !strings.Contains(out.Result.Error, d.Remote) {
		t.Fatalf("the address that was connected to is named: %q", out.Result.Error)
	}
	if _, ok := out.Result.Steps["connect"]; !ok {
		t.Fatalf("the phases that finished are kept: %+v", out.Result.Steps)
	}
}

func TestATimeoutInTheTLSHandshakeSaysSo(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() { // accepts and never answers the handshake
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	out, d := runDirect(t, "https://"+ln.Addr().String()+"/", 400*time.Millisecond, nil)
	if d.FailedPhase != stageTLS || !strings.Contains(out.Result.Error, "TLS handshake") || !strings.Contains(out.Result.Error, "Timed out") {
		t.Fatalf("%q %+v", out.Result.Error, d)
	}
}

func TestARefusedConnectionSaysItNeverConnected(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	out, d := runDirect(t, "http://"+addr+"/", 2*time.Second, nil)
	if d.FailedPhase != stageConnect || !strings.Contains(out.Result.Error, "Could not connect to "+addr) {
		t.Fatalf("%q %+v", out.Result.Error, d)
	}
}

func TestABodyThatStopsPartWayIsAFailureAndSaysWhere(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1000000")
		_, _ = w.Write([]byte("the start of a long body"))
		w.(http.Flusher).Flush()
		time.Sleep(2 * time.Second)
	}))
	defer srv.Close()
	out, d := runDirect(t, srv.URL, 500*time.Millisecond, nil)
	if out.Result.Status != "failed" || d.FailedPhase != stageDownload || !strings.Contains(out.Result.Error, "body did not finish") {
		t.Fatalf("before, this run passed with a cut-off body: %q %+v", out.Result.Error, d)
	}
	if d.Status != 200 {
		t.Fatalf("the status that was answered is kept: %+v", d)
	}
}

func TestARedirectLoopSaysSo(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, r.URL.Path, http.StatusFound)
	}))
	defer srv.Close()
	out, _ := runDirect(t, srv.URL+"/loop", 5*time.Second, nil)
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "redirects in a loop") {
		t.Fatalf("%+v", out.Result)
	}
}

func TestAFailureTextNamesTheProxyAndKeepsTheReasonOfANonTimeout(t *testing.T) {
	got := failureText(context.DeadlineExceeded, stageConnect, "10.1.2.3:3128", "app.example", "10.1.2.3:3128", 10*time.Second)
	if !strings.Contains(got, "connecting to the proxy 10.1.2.3:3128") || !strings.Contains(got, "Timed out after 10.0 s") {
		t.Fatalf("%q", got)
	}
	got = failureText(&net.OpError{Op: "dial", Err: errString("connection reset by peer")}, stageWait, "203.0.113.5:443", "app.example", "", time.Second)
	if !strings.Contains(got, "closed before the server answered") || !strings.Contains(got, "connection reset by peer") {
		t.Fatalf("%q", got)
	}
}

type errString string

func (e errString) Error() string { return string(e) }

func TestAnAPIStepThatTimesOutSaysWhereItStoppedAndAnAnsweredOneSaysWhoAnswered(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			time.Sleep(2 * time.Second)
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer slow.Close()
	steps := []any{
		map[string]any{"name": "fast", "url": slow.URL + "/fast"},
		map[string]any{"name": "slow", "url": slow.URL + "/slow"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
	defer cancel()
	out := runAPI(ctx, Check{Type: "api", Config: map[string]any{"steps": steps, "proxy": "direct"}})
	var d struct {
		Steps []apiStepResult `json:"api_steps"`
	}
	_ = json.Unmarshal(out.Result.Data, &d)
	if len(d.Steps) != 2 || !d.Steps[0].OK || d.Steps[1].OK {
		t.Fatalf("the first step passes, the second stops: %s", out.Result.Data)
	}
	if d.Steps[0].Remote == "" || d.Steps[0].Proto != "HTTP/1.1" {
		t.Fatalf("an answered step says who answered: %+v", d.Steps[0])
	}
	if d.Steps[1].FailedPhase != stageWait || !strings.Contains(d.Steps[1].Error, "nothing came back for") {
		t.Fatalf("the step that timed out says where: %q %q", d.Steps[1].FailedPhase, d.Steps[1].Error)
	}
}

func TestATCPCheckSaysWhetherTheNameOrTheConnectionFailed(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	out := runTCP(context.Background(), Check{Target: addr})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "Could not connect to") || !strings.Contains(string(out.Result.Data), `"failed_phase":"connect"`) {
		t.Fatalf("%q %s", out.Result.Error, out.Result.Data)
	}
	out = runTCP(context.Background(), Check{Target: "no-such-host.invalid:443"})
	if !strings.Contains(out.Result.Error, "DNS lookup of no-such-host.invalid") || !strings.Contains(string(out.Result.Data), `"failed_phase":"dns"`) {
		t.Fatalf("%q %s", out.Result.Error, out.Result.Data)
	}
}

func TestAnSSLCheckWhoseServerSpeaksNoTLSSaysItFailedInTheHandshake(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("HTTP/1.1 400 Bad Request\r\n\r\n"))
			c.Close()
		}
	}()
	out := runSSL(ctx5(t), Check{Target: ln.Addr().String()})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "TLS handshake with") || !strings.Contains(string(out.Result.Data), `"failed_phase":"tls"`) {
		t.Fatalf("%q %s", out.Result.Error, out.Result.Data)
	}
}

// A proxy that opens tunnels to an https server, after holding the CONNECT for a while (or never answering it).
func tunnelProxy(t *testing.T, target string, hold time.Duration, answer bool) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				buf := make([]byte, 4096)
				_, _ = c.Read(buf)
				time.Sleep(hold)
				if !answer {
					time.Sleep(5 * time.Second)
					return
				}
				up, err := net.Dial("tcp", target)
				if err != nil {
					return
				}
				defer up.Close()
				_, _ = c.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
				go func() { _, _ = io.Copy(up, c) }()
				_, _ = io.Copy(c, up)
			}(c)
		}
	}()
	return ln.Addr().String()
}

func proxied(target, proxy string) Check {
	return Check{Type: "http", Target: target, Config: map[string]any{"proxy": "http://" + proxy, "insecure_tls": true}}
}

func TestTheTimeAProxyTakesToOpenATunnelIsNotCountedAsTheServerBeingSlow(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) }))
	defer srv.Close()
	px := tunnelProxy(t, srv.Listener.Addr().String(), 400*time.Millisecond, true)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out := runHTTP(ctx, proxied(srv.URL, px))
	if out.Result.Status != "passed" {
		t.Fatalf("%q", out.Result.Error)
	}
	if got := out.Result.Steps["proxy"]; got < 380 || got > 700 {
		t.Fatalf("the proxy's 400 ms to open the tunnel is its own phase: %v", out.Result.Steps)
	}
	if out.Result.Steps["wait"] > 100 {
		t.Fatalf("the server answered at once, so waiting for it was short: %v", out.Result.Steps)
	}
	var sum int64
	for _, v := range out.Result.Steps {
		sum += v
	}
	if sum != out.Result.DurationMs {
		t.Fatalf("the phases add up to the total: %v vs %d", out.Result.Steps, out.Result.DurationMs)
	}
	var d exchangeData
	var raw map[string]any
	_ = json.Unmarshal(out.Result.Data, &d)
	_ = json.Unmarshal(out.Result.Data, &raw)
	if d.Remote != "" || raw["proxy_addr"] != px {
		t.Fatalf("the address that answered is not the proxy's: remote %q, proxy_addr %v", d.Remote, raw["proxy_addr"])
	}
}

func TestAProxyThatNeverOpensTheTunnelIsNamedAsThat(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	px := tunnelProxy(t, srv.Listener.Addr().String(), 0, false)
	ctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
	defer cancel()
	out := runHTTP(ctx, proxied(srv.URL, px))
	var d exchangeData
	_ = json.Unmarshal(out.Result.Data, &d)
	if d.FailedPhase != stageTunnel || !strings.Contains(out.Result.Error, "waiting for the proxy "+px+" to open a tunnel") {
		t.Fatalf("%q %+v", out.Result.Error, d)
	}
}

func TestAnUnreachableProxyIsNotReportedAsTheServerBeingDown(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	px := ln.Addr().String()
	ln.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out := runHTTP(ctx, proxied("https://site.example.com/", px))
	if !strings.Contains(out.Result.Error, "Could not connect to the proxy "+px) {
		t.Fatalf("%q", out.Result.Error)
	}
}

func TestAPlainHTTPAddressThroughAProxyHasNoTunnelPhase(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) }))
	defer srv.Close()
	fwd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		resp, err := http.Get(r.URL.String())
		if err != nil {
			w.WriteHeader(502)
			return
		}
		defer resp.Body.Close()
		_, _ = io.Copy(w, resp.Body)
	}))
	defer fwd.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out := runHTTP(ctx, Check{Type: "http", Target: srv.URL, Config: map[string]any{"proxy": fwd.URL}})
	if _, has := out.Result.Steps["proxy"]; has || out.Result.Status != "passed" {
		t.Fatalf("%q %v", out.Result.Error, out.Result.Steps)
	}
}

func TestAStoppedRequestShowsTheStageItWasStuckInAsTheTimeSpent(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(2 * time.Second) }))
	defer srv.Close()
	out, _ := runDirect(t, srv.URL, 600*time.Millisecond, nil)
	if out.Result.Steps["wait"] < 500 {
		t.Fatalf("the half second spent waiting is shown as waiting: %v", out.Result.Steps)
	}
	var sum int64
	for _, v := range out.Result.Steps {
		sum += v
	}
	if sum != out.Result.DurationMs {
		t.Fatalf("the steps add up to the run's time: %v vs %d", out.Result.Steps, out.Result.DurationMs)
	}
}

// The certificate facts are read off the one the server presented: when it ends, in whole days from now.
func TestTLSFactsGiveWhenTheCertificateEnds(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	resp, err := srv.Client().Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	cert := resp.TLS.PeerCertificates[0]
	f := tlsFacts(resp.TLS)
	if f["not_after"] != cert.NotAfter.UTC().Format(time.RFC3339) || f["not_before"] != cert.NotBefore.UTC().Format(time.RFC3339) {
		t.Errorf("validity %v / %v, want %v / %v", f["not_before"], f["not_after"], cert.NotBefore, cert.NotAfter)
	}
	want := int(time.Until(cert.NotAfter).Hours() / 24)
	if got, _ := f["days_left"].(int); got < want-1 || got > want {
		t.Errorf("days_left %v, want about %d", f["days_left"], want)
	}
	// a certificate that has ended counts down below zero
	past := &tls.ConnectionState{PeerCertificates: []*x509.Certificate{{NotAfter: time.Now().Add(-49 * time.Hour), NotBefore: time.Now().Add(-90 * 24 * time.Hour)}}}
	if got, _ := tlsFacts(past)["days_left"].(int); got != -3 {
		t.Errorf("an expired certificate should read -3 days (ended 49 hours ago, rounded down), got %v", got)
	}
}

// A site that is up but whose certificate is about to run out is failing its visitors already: with a limit set, the run fails, and says why.
func TestAnHTTPCheckFailsWhenTheCertificateEndsSoon(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) }))
	defer srv.Close()
	left := int(time.Until(srv.Certificate().NotAfter).Hours() / 24) // the test server's certificate lasts a year or so
	if left < 30 {
		t.Skipf("test certificate ends in %d days", left)
	}
	out, _ := runDirect(t, srv.URL, 10*time.Second, map[string]any{"insecure_tls": true})
	if out.Result.Status != "passed" {
		t.Fatalf("with no limit it passes, got %q %q", out.Result.Status, out.Result.Error)
	}
	out, _ = runDirect(t, srv.URL, 10*time.Second, map[string]any{"insecure_tls": true, "cert_warn_days": left - 10})
	if out.Result.Status != "passed" {
		t.Errorf("a limit below the days left passes, got %q %q", out.Result.Status, out.Result.Error)
	}
	out, _ = runDirect(t, srv.URL, 10*time.Second, map[string]any{"insecure_tls": true, "cert_warn_days": left + 10})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "certificate expires in") {
		t.Errorf("a limit above the days left fails and says so, got %q %q", out.Result.Status, out.Result.Error)
	}
}
