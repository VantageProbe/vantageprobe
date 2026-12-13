package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sync"
	"syscall"
	"time"
)

// How far a request got. The stages follow the life of a request: the name lookup, the connection, the TLS handshake, sending the request, waiting
// for the first byte of the answer, and downloading it. A failure is described by the stage it stopped in.
const (
	stageDNS      = "dns"
	stageConnect  = "connect"
	stageTunnel   = "tunnel"
	stageTLS      = "tls"
	stageSend     = "send"
	stageWait     = "wait"
	stageDownload = "download"
	// stageReply is a question sent without a connection (DNS, NTP or SIP over UDP) that got no answer back.
	stageReply = "reply"
	// stageLogin and stageQuery are a database check signing in, and the query it sends once signed in.
	stageLogin = "login"
	stageQuery = "query"
)

// reach follows one request. Through a proxy the connection is to the proxy, so the address reached is the proxy's, not the server's (which only the
// proxy knows), and a request to an https address first asks the proxy to open a tunnel (CONNECT): that wait is its own stage, neither connecting nor
// waiting for the server.
type reach struct {
	mu         sync.Mutex
	stage      string
	remote     string
	proxy      string // host:port of the proxy this hop goes through, "" for a direct one
	tunnelling bool   // the hop is https through a proxy
	connDone   time.Time
	tunnel     time.Duration // all hops
}

func newReach() *reach { return &reach{stage: stageDNS} }

func (r *reach) set(s string) {
	r.mu.Lock()
	r.stage = s
	r.mu.Unlock()
}

// hop says which proxy the request about to be sent goes through ("" for none) and whether it is an https address.
func (r *reach) hop(proxy string, https bool) {
	r.mu.Lock()
	r.proxy, r.tunnelling = proxy, https && proxy != ""
	r.mu.Unlock()
}

// proxyUsed is the proxy the current hop goes through.
func (r *reach) proxyUsed() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.proxy
}

// tunnelTime is how long proxies took to open tunnels, over all hops.
func (r *reach) tunnelTime() (time.Duration, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.tunnel, r.tunnel > 0
}

func (r *reach) where() (stage, remote string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.stage, r.remote
}

// watch adds the stage tracking to a trace, keeping what the trace already does.
func (r *reach) watch(t *httptrace.ClientTrace) {
	dnsStart, dnsDone := t.DNSStart, t.DNSDone
	connStart, gotConn, wrote := t.ConnectStart, t.GotConn, t.WroteRequest
	tlsStart, firstByte := t.TLSHandshakeStart, t.GotFirstResponseByte
	t.DNSStart = func(i httptrace.DNSStartInfo) {
		r.set(stageDNS)
		if dnsStart != nil {
			dnsStart(i)
		}
	}
	t.DNSDone = func(i httptrace.DNSDoneInfo) {
		r.set(stageConnect)
		if dnsDone != nil {
			dnsDone(i)
		}
	}
	connDone := t.ConnectDone
	t.ConnectStart = func(network, addr string) {
		r.mu.Lock()
		r.stage = stageConnect
		if r.proxy == "" || addr != r.proxy {
			r.remote = addr
		}
		r.mu.Unlock()
		if connStart != nil {
			connStart(network, addr)
		}
	}
	t.ConnectDone = func(network, addr string, err error) {
		r.mu.Lock()
		if err == nil && r.tunnelling {
			r.connDone, r.stage = time.Now(), stageTunnel
		}
		r.mu.Unlock()
		if connDone != nil {
			connDone(network, addr, err)
		}
	}
	t.TLSHandshakeStart = func() {
		r.mu.Lock()
		r.stage = stageTLS
		if !r.connDone.IsZero() {
			r.tunnel += time.Since(r.connDone)
			r.connDone = time.Time{}
		}
		r.mu.Unlock()
		if tlsStart != nil {
			tlsStart()
		}
	}
	t.GotConn = func(i httptrace.GotConnInfo) {
		r.mu.Lock()
		r.stage = stageSend
		if i.Conn != nil && r.proxy == "" {
			r.remote = i.Conn.RemoteAddr().String()
		}
		r.mu.Unlock()
		if gotConn != nil {
			gotConn(i)
		}
	}
	t.WroteRequest = func(i httptrace.WroteRequestInfo) {
		r.set(stageWait)
		if wrote != nil {
			wrote(i)
		}
	}
	t.GotFirstResponseByte = func() {
		r.set(stageDownload)
		if firstByte != nil {
			firstByte()
		}
	}
}

func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// failureText says where a request stopped and why, in one sentence: "Timed out in the TLS handshake with 203.0.113.7:443 after 10 s".
// host is the name being reached, via the proxy the check goes through ("" for none).
func failureText(err error, stage, remote, host, proxy string, elapsed time.Duration) string {
	after := fmt.Sprintf("%.1f s", elapsed.Seconds())
	at := remote
	if at == "" {
		at = host
	}
	through := ""
	if proxy != "" {
		through = " through the proxy " + proxy
	}
	timed := isTimeout(err)
	detail := cleanError(err)
	switch stage {
	case stageDNS:
		if proxy != "" { // the name looked up is the proxy's: it looks up the server's itself
			if timed {
				return fmt.Sprintf("Timed out after %s looking up the proxy %s", after, proxy)
			}
			return fmt.Sprintf("The name of the proxy %s could not be looked up: %s", proxy, detail)
		}
		if timed {
			return fmt.Sprintf("Timed out after %s in the DNS lookup of %s", after, host)
		}
		return fmt.Sprintf("The DNS lookup of %s failed: %s", host, detail)
	case stageConnect:
		if proxy != "" {
			if timed {
				return fmt.Sprintf("Timed out after %s connecting to the proxy %s", after, proxy)
			}
			return fmt.Sprintf("Could not connect to the proxy %s: %s", proxy, detail)
		}
		if timed {
			return fmt.Sprintf("Timed out after %s connecting to %s", after, at)
		}
		return fmt.Sprintf("Could not connect to %s: %s", at, detail)
	case stageTunnel:
		if timed {
			return fmt.Sprintf("Timed out after %s waiting for the proxy %s to open a tunnel to %s (it could not reach the server, or is not allowing it)", after, proxy, host)
		}
		return fmt.Sprintf("The proxy %s did not open a tunnel to %s: %s", proxy, host, detail)
	case stageTLS:
		if timed {
			return fmt.Sprintf("Timed out after %s in the TLS handshake with %s%s", after, at, through)
		}
		return fmt.Sprintf("The TLS handshake with %s%s failed: %s", at, through, detail)
	case stageSend:
		if timed {
			return fmt.Sprintf("Timed out after %s sending the request to %s%s", after, at, through)
		}
		return fmt.Sprintf("Could not send the request to %s%s: %s", at, through, detail)
	case stageWait:
		if timed {
			return fmt.Sprintf("Connected to %s%s, but nothing came back for %s (waiting for the first byte)", at, through, after)
		}
		return fmt.Sprintf("The connection to %s%s closed before the server answered: %s", at, through, detail)
	case stageDownload:
		if timed {
			return fmt.Sprintf("%s answered%s, but the body did not finish within %s", at, through, after)
		}
		return fmt.Sprintf("The connection to %s%s broke while the answer was being received: %s", at, through, detail)
	}
	return detail
}

// cleanError is an error without the request wrapper ("Get \"https://...\": ...") the standard client puts on it, which the sentence around it already says.
func cleanError(err error) string {
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		return ue.Err.Error()
	}
	return err.Error()
}

// tlsFacts is what the handshake agreed on, for the run page.
func tlsFacts(s *tls.ConnectionState) map[string]any {
	if s == nil {
		return nil
	}
	out := map[string]any{"version": tlsVersion(s.Version), "cipher": tls.CipherSuiteName(s.CipherSuite)}
	if s.NegotiatedProtocol != "" {
		out["alpn"] = s.NegotiatedProtocol
	}
	if len(s.PeerCertificates) > 0 {
		c := s.PeerCertificates[0]
		out["subject"] = c.Subject.CommonName
		out["issuer"] = c.Issuer.CommonName
		out["not_before"] = c.NotBefore.UTC().Format(time.RFC3339)
		out["not_after"] = c.NotAfter.UTC().Format(time.RFC3339)
		out["days_left"] = int(math.Floor(time.Until(c.NotAfter).Hours() / 24)) // whole days; negative once it has expired
	}
	return out
}

func tlsVersion(v uint16) string {
	switch v {
	case tls.VersionTLS10:
		return "TLS 1.0"
	case tls.VersionTLS11:
		return "TLS 1.1"
	case tls.VersionTLS12:
		return "TLS 1.2"
	case tls.VersionTLS13:
		return "TLS 1.3"
	}
	return fmt.Sprintf("0x%04x", v)
}

// requestHeadersSent are the headers of a request as they went out, with the ones the transport adds on its own.
func requestHeadersSent(req *http.Request, uncompressed bool) http.Header {
	h := req.Header.Clone()
	if h.Get("Host") == "" {
		h.Set("Host", req.URL.Host)
	}
	if uncompressed && h.Get("Accept-Encoding") == "" {
		h.Set("Accept-Encoding", "gzip")
	}
	return h
}

// What a failing answer keeps of its body: enough to read an error page, not a whole one.
const maxHTTPBodyKept = 8 << 10

// addExchange puts what the run page shows of an HTTP request into the result: how it was sent, how it was answered (status, protocol, headers,
// the address that answered, the TLS agreed on) and, when the run failed, the start of the body. Credentials in headers and in the address are replaced
// here; secret values inside a body are removed by the control plane.
func addExchange(data map[string]any, c Check, req *http.Request, resp *http.Response, body []byte, remote string, failed bool) {
	data["method"] = req.Method
	data["url"] = redactQuery(c.Target)
	if u, ok := data["final_url"].(string); ok {
		data["final_url"] = redactQuery(u)
	}
	data["status_text"] = resp.Status
	data["proto"] = resp.Proto
	if remote != "" {
		data["remote_addr"] = remote
	}
	if t := tlsFacts(resp.TLS); t != nil {
		data["tls"] = t
	}
	answer := apiMessage{Headers: redactHeaders(resp.Header), ContentType: resp.Header.Get("Content-Type"), BodyBytes: len(body)}
	if resp.Uncompressed {
		if answer.Headers == nil {
			answer.Headers = map[string]string{}
		}
		answer.Headers["Content-Encoding"] = "gzip (decoded by the agent)"
	}
	if failed {
		answer.Body, answer.Truncated, answer.Note = keepBody(answer.ContentType, body, maxHTTPBodyKept)
	}
	data["request"] = apiMessage{Headers: redactHeaders(requestHeadersSent(req, resp.Uncompressed))}
	data["response"] = answer
}

// dialFailure is the result of a connection that could not be made: it names the stage (name lookup or connect), the address, and how long it took.
func dialFailure(err error, target string, elapsed time.Duration) runOutput {
	stage := stageConnect
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		stage = stageDNS
	}
	host, remote := target, ""
	if h, _, e := net.SplitHostPort(target); e == nil {
		host = h
		if stage == stageConnect {
			remote = target // the port says which service refused
		}
	}
	return runOutput{Result: Result{
		Status:     "failed",
		Error:      failureText(err, stage, remote, host, "", elapsed),
		DurationMs: ms(elapsed),
		Data:       mustJSON(map[string]any{"failed_phase": stage}),
	}}
}

// hopProxy is the proxy (host:port) a request will go through, "" when it is sent direct (no proxy, or a host the proxy is bypassed for).
func hopProxy(tr *http.Transport, req *http.Request) string {
	if tr == nil || tr.Proxy == nil {
		return ""
	}
	if u, err := tr.Proxy(req); err == nil && u != nil {
		return proxyHostPort(u)
	}
	return ""
}

// stepFor is the name of the timing step a stage is shown as.
func stepFor(stage string) string {
	switch stage {
	case stageTunnel:
		return "proxy"
	case stageSend:
		return stageWait
	}
	return stage
}

// spendRest gives the time of a request that stopped, which no completed stage accounts for, to the stage it stopped in, so the bar of the run
// shows where the time went (a 10 s timeout is 10 s of connecting, or of waiting, not 8 ms and a gap).
func spendRest(steps map[string]int64, stage string, total time.Duration) {
	var sum int64
	for _, v := range steps {
		sum += v
	}
	if rest := ms(total) - sum; rest > 0 && stage != "" {
		steps[stepFor(stage)] += rest
	}
}

// failedIn is a failed result that names the stage it stopped in, for the checks that do not fail through dialFailure.
func failedIn(stage string, err error) runOutput {
	return runOutput{Result: Result{Status: "failed", Error: err.Error(), Data: mustJSON(map[string]any{"failed_phase": stage})}}
}

// noAnswer is a question sent over UDP (what: "DNS", "NTP", "SIP") to server that got nothing back: a refusal is the host saying that nothing
// listens on the port, and otherwise the question went unanswered.
func noAnswer(what, server string, err error) runOutput {
	stage := failStage(err, stageReply)
	if stage == stageConnect {
		return failedIn(stage, fmt.Errorf("nothing answers %s on %s: its host says the port is closed", what, server))
	}
	return failedIn(stage, fmt.Errorf("no %s answer from %s: %s", what, server, cleanError(err)))
}

// failStage is the stage an error stopped a check in, from the error itself: the name lookup, the connection (refused, unreachable, or a dial
// that timed out), the TLS handshake, or else the stage given (where the check was when it failed). A refusal to a question sent over UDP is
// the server's host saying nothing listens on the port, so it counts as the connection too.
func failStage(err error, otherwise string) string {
	var dnsErr *net.DNSError
	var opErr *net.OpError
	var certErr *tls.CertificateVerificationError
	var recErr tls.RecordHeaderError
	switch {
	case errors.As(err, &dnsErr):
		return stageDNS
	case errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		return stageConnect
	case errors.As(err, &opErr) && opErr.Op == "dial":
		return stageConnect
	case errors.As(err, &certErr), errors.As(err, &recErr):
		return stageTLS
	}
	return otherwise
}
