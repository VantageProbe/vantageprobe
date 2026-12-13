package main

import (
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptrace"
	"strconv"
	"strings"
	"sync"
	"time"
)

func ms(d time.Duration) int64 { return d.Milliseconds() }

func cfgString(c map[string]any, key, def string) string {
	if v, ok := c[key].(string); ok && v != "" {
		return v
	}
	return def
}

func cfgInt(c map[string]any, key string, def int) int {
	switch v := c[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case int64:
		return int(v)
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
			return n
		}
	}
	return def
}

func failed(err error) runOutput {
	return runOutput{Result: Result{Status: "failed", Error: err.Error()}}
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

// ---- HTTP -------------------------------------------------------------------

// redirectHop is one redirect on the way to the page: the address that answered with it, its
// status, the address it pointed to, and how long
// it took from the request being sent to that answer arriving.
type redirectHop struct {
	From   string `json:"from"`
	Status int    `json:"status"`
	To     string `json:"to"`
	Ms     int64  `json:"ms"`
	Via    string `json:"via,omitempty"` // the proxy this request went through; empty when it was direct
}

// httpPhases splits a request's time into phases that add up to total: dns, connect, proxy (the tunnel a proxy opens to an https server) and tls are summed over every hop; redirects is the
// earlier hops' time apart from their handshakes; wait is the final hop's time to first byte apart from its handshakes; download is the rest.
func httpPhases(total, beforeFinalHop, finalHopToFirstByte, dns, conn, tunnel, tlsT, earlierHandshakes, finalHandshakes time.Duration, redirected, sawDNS, sawConn, sawTunnel, sawTLS, sawFirstByte bool) map[string]int64 {
	clamp := func(d time.Duration) time.Duration {
		if d < 0 {
			return 0
		}
		return d
	}
	steps := map[string]int64{}
	var sum int64
	put := func(name string, d time.Duration) {
		v := ms(d)
		steps[name] = v
		sum += v
	}
	if sawDNS {
		put("dns", dns)
	}
	if sawConn {
		put("connect", conn)
	}
	if sawTunnel {
		put("proxy", tunnel)
	}
	if sawTLS {
		put("tls", tlsT)
	}
	if redirected {
		put("redirects", clamp(beforeFinalHop-earlierHandshakes))
	}
	if sawFirstByte {
		put("wait", clamp(finalHopToFirstByte-finalHandshakes))
	}
	rest := ms(total) - sum
	if rest < 0 { // the parts were each rounded up: take the excess off the longest, so the parts still add up exactly
		longest := ""
		for k, v := range steps {
			if longest == "" || v > steps[longest] {
				longest = k
			}
		}
		if longest != "" {
			steps[longest] += rest
		}
		rest = 0
	}
	steps["download"] = rest
	return steps
}

func runHTTP(ctx context.Context, c Check) runOutput {
	method := strings.ToUpper(cfgString(c.Config, "method", "GET"))
	reqBody, bodyType := requestBody(c.Config)
	req, err := http.NewRequestWithContext(ctx, method, c.Target, reqBody)
	if err != nil {
		return failed(err)
	}
	req.Header.Set("User-Agent", "vantageprobe-agent/"+version)
	// Asking for gzip ourselves (what the client does on its own) keeps the body as it came over the wire, so its size on the wire can be counted before it is unpacked.
	req.Header.Set("Accept-Encoding", "gzip")
	if bodyType != "" {
		req.Header.Set("Content-Type", bodyType)
	}
	for k, v := range requestHeaders(c.Config) { // the check's own headers win over the agent's
		req.Header.Set(k, v)
	}
	traceID := ""
	if cfgBool(c.Config, "traceparent", false) {
		traceID = newTraceID()
		req.Header.Set("traceparent", traceparent(traceID))
	}

	// Phases are measured separately and sum to the total, so none overlaps another.
	type handshakes struct {
		dns, conn, tunnel, tls             time.Duration
		sawDNS, sawConn, sawTunnel, sawTLS bool
	}
	var earlier, cur handshakes
	var dnsAt, connFirst, tlsAt, firstByte, gotConn, wroteReq time.Time
	start := time.Now()
	// net/http dials in a goroutine of its own, which can still be running when a timeout ends the request: what the callbacks write is read under this lock.
	var tmu sync.Mutex
	var lastConn net.Conn
	var connReused bool
	locked := func(f func()) {
		tmu.Lock()
		defer tmu.Unlock()
		f()
	}
	trace := &httptrace.ClientTrace{
		DNSStart: func(httptrace.DNSStartInfo) { locked(func() { dnsAt = time.Now() }) },
		DNSDone:  func(httptrace.DNSDoneInfo) { locked(func() { cur.dns += time.Since(dnsAt); cur.sawDNS = true }) },
		ConnectStart: func(_, _ string) {
			locked(func() {
				if connFirst.IsZero() { // several addresses may be tried together: the connect is from the first try to the one that worked
					connFirst = time.Now()
				}
			})
		},
		ConnectDone: func(_, _ string, err error) {
			locked(func() {
				if err == nil && !connFirst.IsZero() {
					cur.conn += time.Since(connFirst)
					cur.sawConn = true
					connFirst = time.Time{}
				}
			})
		},
		TLSHandshakeStart: func() { locked(func() { tlsAt = time.Now() }) },
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			locked(func() {
				if err == nil {
					cur.tls += time.Since(tlsAt)
					cur.sawTLS = true
				}
			})
		},
		GotFirstResponseByte: func() { locked(func() { firstByte = time.Now() }) },
		GotConn: func(i httptrace.GotConnInfo) {
			locked(func() { gotConn = time.Now(); lastConn = i.Conn; connReused = i.Reused })
		},
		WroteRequest: func(httptrace.WroteRequestInfo) { locked(func() { wroteReq = time.Now() }) },
	}
	rc := newReach()
	rc.watch(trace)
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))

	tr, terr := transportFor(c)
	if terr != nil {
		return failed(terr)
	}
	if err := signRequest(ctx, req, c, tr); err != nil {
		return runOutput{Result: Result{Status: "failed", Error: "Sign-in: " + err.Error(), Data: mustJSON(map[string]any{"failed_phase": "sign-in", "method": method, "url": redactQuery(c.Target)})}}
	}
	expect, expectText, serr := statusRule(c.Config["expect_status"])
	if serr != nil {
		return failed(serr)
	}
	follow := cfgBool(c.Config, "follow_redirects", true)
	rc.hop(hopProxy(tr, req), req.URL.Scheme == "https")
	// Redirects are followed as usual and written down: each hop's address, status, where it
	// pointed and how long it took to answer.
	var chain []redirectHop
	mark := start
	client := &http.Client{Transport: tr, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if !follow { // the redirect is the answer being checked
			return http.ErrUseLastResponse
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		now := time.Now()
		if next.Response != nil {
			chain = append(chain, redirectHop{From: via[len(via)-1].URL.String(), Status: next.Response.StatusCode, To: next.URL.String(), Ms: ms(now.Sub(mark)), Via: rc.proxyUsed()})
		}
		mark = now
		earlier.tunnel, earlier.sawTunnel = rc.tunnelTime()
		rc.hop(hopProxy(tr, next), next.URL.Scheme == "https")
		earlier.dns, earlier.conn, earlier.tls = earlier.dns+cur.dns, earlier.conn+cur.conn, earlier.tls+cur.tls
		earlier.sawDNS, earlier.sawConn, earlier.sawTLS = earlier.sawDNS || cur.sawDNS, earlier.sawConn || cur.sawConn, earlier.sawTLS || cur.sawTLS
		cur = handshakes{}
		return nil
	}}
	resp, err := client.Do(req)
	if err != nil {
		tmu.Lock()
		defer tmu.Unlock()
		stage, remote := rc.where()
		took := time.Since(start)
		msg := failureText(err, stage, remote, req.URL.Hostname(), rc.proxyUsed(), took)
		if strings.Contains(err.Error(), "stopped after 10 redirects") {
			msg = "Stopped after 10 redirects: the address redirects in a loop"
		}
		done := map[string]int64{}
		if earlier.sawDNS || cur.sawDNS {
			done["dns"] = ms(earlier.dns + cur.dns)
		}
		if earlier.sawConn || cur.sawConn {
			done["connect"] = ms(earlier.conn + cur.conn)
		}
		if tt, ok := rc.tunnelTime(); ok {
			done["proxy"] = ms(tt)
		}
		if earlier.sawTLS || cur.sawTLS {
			done["tls"] = ms(earlier.tls + cur.tls)
		}
		spendRest(done, stage, took)
		data := map[string]any{"failed_phase": stage, "method": method, "url": redactQuery(c.Target), "request": apiMessage{Headers: redactHeaders(requestHeadersSent(req, true))}}
		if remote != "" {
			data["remote_addr"] = remote
		}
		if p := rc.proxyUsed(); p != "" {
			data["proxy_addr"] = p
		}
		if len(chain) > 0 {
			data["redirects"] = map[string]any{"hops": chain, "count": len(chain)}
		}
		return runOutput{Result: Result{Status: "failed", Error: msg, Steps: done, DurationMs: ms(took), Data: mustJSON(data)}}
	}
	defer resp.Body.Close()
	// Read the connection's counters now and again after the body: a server that closes the connection when it is done takes them with it.
	tmu.Lock()
	tcp := tcpStats(lastConn)
	tmu.Unlock()
	wire := &countReader{r: resp.Body}
	var unpacked io.Reader = wire
	if strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
		if gz, gerr := gzip.NewReader(wire); gerr == nil {
			unpacked = gz
			resp.Header.Del("Content-Encoding") // as the client does when it unpacks for you
			resp.Header.Del("Content-Length")
			resp.Uncompressed = true
		}
	}
	body, rerr := io.ReadAll(io.LimitReader(unpacked, 5<<20))
	total := time.Since(start)
	tmu.Lock()
	if later := tcpStats(lastConn); later != nil {
		tcp = later
	}
	reused := connReused
	tmu.Unlock()
	if rerr != nil && !errors.Is(rerr, io.EOF) {
		_, remote := rc.where()
		data := map[string]any{"failed_phase": stageDownload, "status_code": resp.StatusCode, "method": method, "url": redactQuery(c.Target)}
		if remote != "" {
			data["remote_addr"] = remote
		}
		if p := rc.proxyUsed(); p != "" {
			data["proxy_addr"] = p
		}
		return runOutput{Result: Result{Status: "failed", Error: failureText(rerr, stageDownload, remote, req.URL.Hostname(), rc.proxyUsed(), total), DurationMs: ms(total), Data: mustJSON(data)}}
	}
	view := httpView{status: resp.StatusCode, body: body, header: resp.Header, totalMs: ms(total)}

	allTunnel, sawTunnel := rc.tunnelTime()
	cur.tunnel = allTunnel - earlier.tunnel
	steps := httpPhases(total, mark.Sub(start), firstByte.Sub(mark), earlier.dns+cur.dns, earlier.conn+cur.conn, allTunnel, earlier.tls+cur.tls,
		earlier.dns+earlier.conn+earlier.tunnel+earlier.tls, cur.dns+cur.conn+cur.tunnel+cur.tls, len(chain) > 0,
		earlier.sawDNS || cur.sawDNS, earlier.sawConn || cur.sawConn, sawTunnel, earlier.sawTLS || cur.sawTLS, !firstByte.IsZero())

	data := map[string]any{"status_code": resp.StatusCode, "bytes": len(body), "final_url": resp.Request.URL.String()}
	if tcp != nil {
		tcp["connection_reused"] = reused
		if p := rc.proxyUsed(); p != "" {
			tcp["to_proxy"] = true // the connection counted here is the one to the proxy
		}
		data["tcp"] = tcp
	}
	if !firstByte.IsZero() {
		data["ttfb_ms"] = ms(firstByte.Sub(start)) // from the start of the request to the first byte of the answer, redirects and handshakes included
	}
	// What the answer weighed in transit (compressed, when the server compressed it), how fast it came down, and how long sending the request took. Sending is part of waiting, not added to it.
	tmu.Lock()
	sent := wroteReq.Sub(gotConn)
	tmu.Unlock()
	if sent > 0 && !wroteReq.IsZero() && !gotConn.IsZero() {
		data["send_ms"] = tenth(sent)
	}
	data["wire_bytes"] = wire.n
	if dl := steps["download"]; dl >= 1 && wire.n > 0 {
		data["throughput_mbs"] = math.Round(float64(wire.n)/1e6/(float64(dl)/1000)*100) / 100
	}
	if len(chain) > 0 {
		var spent int64
		for _, h := range chain {
			spent += h.Ms
		}
		data["redirects"] = map[string]any{"hops": chain, "count": len(chain), "total_ms": spent}
	}
	if resp.TLS != nil && len(resp.TLS.PeerCertificates) > 0 {
		data["tls_expires"] = resp.TLS.PeerCertificates[0].NotAfter.UTC().Format(time.RFC3339)
	}
	if traceID != "" {
		data["trace_id"] = traceID
	}
	out := runOutput{Result: Result{Status: "passed", Steps: steps, DurationMs: ms(total), Data: mustJSON(data)}}

	switch {
	case expect != nil && !expect(resp.StatusCode):
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("expected HTTP %s, got %d", expectText, resp.StatusCode)
	case expect == nil && resp.StatusCode >= 400:
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("unexpected HTTP status %d", resp.StatusCode)
	}
	if sub := cfgString(c.Config, "body_contains", ""); sub != "" && out.Result.Status == "passed" &&
		!strings.Contains(string(body), sub) {
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("response does not contain %q", sub)
	}
	if results, fail := evalAssertions(c.Config["assertions"], view); len(results) > 0 {
		var d map[string]any
		_ = json.Unmarshal(out.Result.Data, &d)
		d["assertions"] = results
		out.Result.Data = mustJSON(d)
		if fail != "" && out.Result.Status == "passed" {
			out.Result.Status, out.Result.Error = "failed", fail
		}
	}
	var kept map[string]any
	_ = json.Unmarshal(out.Result.Data, &kept)
	_, remote := rc.where()
	addExchange(kept, c, req, resp, body, remote, out.Result.Status != "passed")
	if p := rc.proxyUsed(); p != "" {
		kept["proxy_addr"] = p
	}
	// the certificate is part of the answer: a site that is up but is about to show its visitors a warning has already failed them
	if warn := cfgInt(c.Config, "cert_warn_days", 0); warn > 0 && out.Result.Status == "passed" {
		if t, ok := kept["tls"].(map[string]any); ok {
			if days, ok := t["days_left"].(int); ok && days < warn {
				out.Result.Status = "failed"
				if days < 0 {
					out.Result.Error = fmt.Sprintf("certificate expired %d days ago", -days)
				} else {
					out.Result.Error = fmt.Sprintf("certificate expires in %d days (alert below %d)", days, warn)
				}
			}
		}
	}
	// HTTP/3: what the site offers (Alt-Svc), and with http3 set, whether a QUIC server answers on UDP from here
	if req.URL.Scheme == "https" {
		host, _, _ := net.SplitHostPort(remote)
		port := req.URL.Port()
		if port == "" {
			port = "443"
		}
		r3, fail := http3Report(ctx, cfgString(c.Config, "http3", ""), resp.Header.Get("Alt-Svc"), host, port, rc.proxyUsed() != "")
		if r3 != nil {
			kept["http3"] = r3
		}
		if fail != "" && out.Result.Status == "passed" {
			out.Result.Status, out.Result.Error = "failed", fail
		}
	}
	out.Result.Data = mustJSON(kept)
	return out
}

// ---- TCP --------------------------------------------------------------------

func runTCP(ctx context.Context, c Check) runOutput {
	start := time.Now()
	var d net.Dialer
	conn, di, err := dialTimed(ctx, &d, "tcp", c.Target)
	took := time.Since(start)
	if err != nil {
		return dialFailure(err, c.Target, took)
	}
	remote := conn.RemoteAddr().String()
	conn.Close()
	steps := map[string]int64{}
	di.record(steps, start)
	return runOutput{Result: Result{
		Status: "passed", DurationMs: ms(took),
		Steps: steps,
		Data:  mustJSON(map[string]any{"remote_addr": remote}),
	}}
}

// ---- DNS --------------------------------------------------------------------

func runDNS(ctx context.Context, c Check) runOutput {
	if cfgBool(c.Config, "trace", false) {
		return runDNSTrace(ctx, c)
	}
	if cfgBool(c.Config, "dnssec", false) {
		return runDNSSEC(ctx, c)
	}
	if list := strings.FieldsFunc(cfgString(c.Config, "servers", ""), func(r rune) bool { return r == ',' || r == ' ' }); len(list) > 1 {
		return runDNSMulti(ctx, c, list)
	}
	if rt := strings.ToUpper(cfgString(c.Config, "record_type", "A")); wantsWire(c, rt) {
		return runDNSWire(ctx, c, rt)
	}
	r := net.DefaultResolver
	if server := cfgString(c.Config, "server", ""); server != "" {
		if !strings.Contains(server, ":") {
			server += ":53"
		}
		r = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "udp", server)
		}}
	}
	rtype := strings.ToUpper(cfgString(c.Config, "record_type", "A"))
	start := time.Now()
	var answers []string
	var err error
	switch rtype {
	case "A", "AAAA":
		network := "ip4"
		if rtype == "AAAA" {
			network = "ip6"
		}
		var ips []net.IP
		ips, err = r.LookupIP(ctx, network, c.Target)
		for _, ip := range ips {
			answers = append(answers, ip.String())
		}
	case "CNAME":
		var s string
		s, err = r.LookupCNAME(ctx, c.Target)
		answers = []string{s}
	case "TXT":
		answers, err = r.LookupTXT(ctx, c.Target)
	case "MX":
		var mx []*net.MX
		mx, err = r.LookupMX(ctx, c.Target)
		for _, m := range mx {
			answers = append(answers, fmt.Sprintf("%d %s", m.Pref, m.Host))
		}
	case "NS":
		var ns []*net.NS
		ns, err = r.LookupNS(ctx, c.Target)
		for _, n := range ns {
			answers = append(answers, n.Host)
		}
	default:
		return failed(fmt.Errorf("unsupported record_type %q", rtype))
	}
	took := time.Since(start)
	if err != nil {
		return failedIn(failStage(err, stageReply), err)
	}
	out := runOutput{Result: Result{
		Status: "passed", DurationMs: ms(took),
		Steps: map[string]int64{"lookup": ms(took)},
		Data:  mustJSON(map[string]any{"record_type": rtype, "answers": answers}),
	}}
	if want := cfgString(c.Config, "expect", ""); want != "" {
		found := false
		for _, a := range answers {
			if strings.Contains(a, want) {
				found = true
			}
		}
		if !found {
			out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("no answer contains %q", want)
		}
	}
	return out
}

// countReader counts the bytes read through it.
type countReader struct {
	r io.Reader
	n int64
}

func (c *countReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}
