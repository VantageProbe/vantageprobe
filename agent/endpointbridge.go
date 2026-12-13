package main

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The bridge between the browser extension and the endpoint agent.
//
// The extension measures what the person's browser gets from the apps the team chose; the agent is what talks to the control plane, so the
// extension hands its reports to the agent over the loopback interface and the agent sends them with its next check-in. Nothing here is reachable
// from another machine, and a web page cannot use it: a request is served only when it comes from a browser extension (its Origin says so, and a
// page cannot set that), is addressed to the loopback name (which defeats DNS rebinding), and is JSON.
//
// What passes is further narrowed to the domains the team chose, here and again in the control plane.

const defaultBridgePort = 17621

// extensionHeader is what the extension adds to its requests (see endpoint-extension/background.js).
const extensionHeader = "X-VantageProbe-Extension"

// appMinute is what the extension reports for one domain in one minute.
type appMinute struct {
	Domain   string   `json:"domain"`
	TS       int64    `json:"ts"` // milliseconds since 1970: the start of the minute
	Requests int      `json:"requests"`
	Errors   int      `json:"errors"`
	Pages    int      `json:"pages"`
	TTFB50   *float64 `json:"ttfb_p50,omitempty"`
	TTFB95   *float64 `json:"ttfb_p95,omitempty"`
	Total50  *float64 `json:"total_p50,omitempty"`
	Total95  *float64 `json:"total_p95,omitempty"`
	Bytes    *int64   `json:"bytes,omitempty"`
}

var domainLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
var ipv4 = regexp.MustCompile(`^\d{1,3}(\.\d{1,3}){3}$`)
var allDigits = regexp.MustCompile(`^\d+$`)

// normalizeAppDomain is the same reduction the control plane makes (see endpointapps.ts): the host, lowercase, or "*.host".
func normalizeAppDomain(in string) string {
	s := strings.ToLower(strings.TrimSpace(in))
	if i := strings.Index(s, "://"); i >= 0 {
		s = s[i+3:]
	}
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	if i := strings.LastIndex(s, "@"); i >= 0 {
		s = s[i+1:]
	}
	if i := strings.LastIndex(s, ":"); i >= 0 && allDigits.MatchString(s[i+1:]) {
		s = s[:i]
	}
	s = strings.TrimSuffix(s, ".")
	if s == "" || len(s) > 253 {
		return ""
	}
	wild := strings.HasPrefix(s, "*.")
	host := strings.TrimPrefix(s, "*.")
	if ipv4.MatchString(host) {
		if wild {
			return ""
		}
		for _, p := range strings.Split(host, ".") {
			if n, _ := strconv.Atoi(p); n > 255 {
				return ""
			}
		}
		return host
	}
	labels := strings.Split(host, ".")
	for _, l := range labels {
		if !domainLabel.MatchString(l) {
			return ""
		}
	}
	if wild && len(labels) < 2 {
		return ""
	}
	if allDigits.MatchString(labels[len(labels)-1]) {
		return ""
	}
	return s
}

// hostMatchesApp: the name itself, or a name under a "*." entry.
func hostMatchesApp(host, app string) bool {
	host = strings.ToLower(host)
	if strings.HasPrefix(app, "*.") {
		base := app[2:]
		return host == base || strings.HasSuffix(host, "."+base)
	}
	return host == app
}

// observed adds what the extension reported, keeping only minutes of a chosen domain with plausible numbers. It returns how many it kept.
func (e *endpointAgent) observed(in []appMinute, now time.Time) int {
	e.obsMu.Lock()
	defer e.obsMu.Unlock()
	kept := 0
	for _, m := range in {
		host := normalizeAppDomain(m.Domain)
		if host == "" || strings.HasPrefix(host, "*.") {
			continue
		}
		ok := false
		for _, a := range e.observe {
			if hostMatchesApp(host, a) {
				ok = true
				break
			}
		}
		t := time.UnixMilli(m.TS)
		if !ok || m.Requests < 1 || m.Requests > 1_000_000 || t.Before(now.Add(-3*time.Hour)) || t.After(now.Add(5*time.Minute)) {
			continue
		}
		m.Domain = host
		m.Errors = max(0, min(m.Errors, m.Requests))
		m.Pages = max(0, min(m.Pages, m.Requests))
		e.pendingA = append(e.pendingA, m)
		kept++
	}
	if len(e.pendingA) > 1200 { // a long time offline keeps the newest
		e.pendingA = e.pendingA[len(e.pendingA)-1200:]
	}
	return kept
}

// takeObserved hands over what is waiting, for the check-in.
func (e *endpointAgent) takeObserved() []appMinute {
	e.obsMu.Lock()
	defer e.obsMu.Unlock()
	return append([]appMinute(nil), e.pendingA...)
}

// sentObserved drops what the control plane accepted (and only that: more may have arrived meanwhile).
func (e *endpointAgent) sentObserved(n int) {
	e.obsMu.Lock()
	defer e.obsMu.Unlock()
	if n > len(e.pendingA) {
		n = len(e.pendingA)
	}
	e.pendingA = e.pendingA[n:]
}

// setObserve records the domains the team chose; nothing is kept for a domain that is no longer on the list.
func (e *endpointAgent) setObserve(domains []string) {
	var clean []string
	for _, d := range domains {
		if n := normalizeAppDomain(d); n != "" {
			clean = append(clean, n)
		}
	}
	e.obsMu.Lock()
	defer e.obsMu.Unlock()
	e.observe = clean
	if len(clean) == 0 {
		e.pendingA = nil
		return
	}
	kept := e.pendingA[:0]
	for _, m := range e.pendingA {
		for _, a := range clean {
			if hostMatchesApp(m.Domain, a) {
				kept = append(kept, m)
				break
			}
		}
	}
	e.pendingA = kept
}

type bridge struct {
	e   *endpointAgent
	now func() time.Time
	// ids limits the extensions that are served to these (ENDPOINT_EXTENSION_IDS, comma separated); empty serves any extension
	ids map[string]bool
	mu  sync.Mutex
	// a request budget per minute, so a runaway extension cannot fill the agent's memory
	windowStart time.Time
	count       int
}

// extensionOrigin returns the extension's id when the Origin is a browser extension's.
func extensionOrigin(origin string) (string, bool) {
	for _, p := range []string{"chrome-extension://", "moz-extension://", "safari-web-extension://"} {
		if strings.HasPrefix(origin, p) {
			id := strings.TrimSuffix(strings.TrimPrefix(origin, p), "/")
			if id != "" && !strings.ContainsAny(id, "/?#:@ ") {
				return id, true
			}
		}
	}
	return "", false
}

// loopbackHost: the Host header names the loopback interface, so a page that makes the browser resolve its own name to 127.0.0.1 is refused.
func loopbackHost(h string) bool {
	host := h
	if hh, _, err := net.SplitHostPort(h); err == nil {
		host = hh
	}
	host = strings.Trim(host, "[]")
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func (b *bridge) allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if t := b.now(); t.Sub(b.windowStart) >= time.Minute {
		b.windowStart, b.count = t, 0
	}
	b.count++
	return b.count <= 120
}

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	deny := func(code int, msg string) { http.Error(w, msg, code) }
	if !loopbackHost(r.Host) {
		deny(http.StatusForbidden, "not the loopback address")
		return
	}
	origin := r.Header.Get("Origin")
	id, ok := extensionOrigin(origin)
	// Some browsers (Edge has been seen doing it) send no Origin at all when an extension fetches a loopback address it has a right to
	// reach. The extension then says who it is with a header of its own. That is safe against web pages: a page that adds a header to a
	// request to another origin makes the browser send a preflight first, the preflight carries the page's Origin, and that is refused
	// above. A page's plain request carries an Origin and is refused too. So only a request with neither an Origin nor a page behind it
	// gets in this way, and anything on this computer can forge an Origin anyway.
	if !ok && origin == "" && r.Header.Get(extensionHeader) != "" {
		ok = true
	}
	if !ok {
		log.Printf("bridge: refused a request (origin %q): only a browser extension may use this", origin)
		deny(http.StatusForbidden, "only a browser extension may use this")
		return
	}
	if len(b.ids) > 0 && id != "" && !b.ids[id] {
		deny(http.StatusForbidden, "this extension is not allowed")
		return
	}
	if len(b.ids) > 0 && id == "" {
		deny(http.StatusForbidden, "this extension is not allowed (it sent no Origin, so it cannot be told apart)")
		return
	}
	h := w.Header()
	if origin != "" {
		h.Set("Access-Control-Allow-Origin", origin)
	}
	h.Set("Vary", "Origin")
	h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Content-Type, "+extensionHeader)
	h.Set("Access-Control-Max-Age", "600")
	h.Set("Cache-Control", "no-store")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if !b.allow() {
		deny(http.StatusTooManyRequests, "slow down")
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/v1/status":
		b.e.obsMu.Lock()
		domains := append([]string{}, b.e.observe...)
		b.e.obsMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"agent": "vantageprobe-endpoint", "version": version, "domains": domains})
	case r.Method == http.MethodPost && r.URL.Path == "/v1/observations":
		if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			deny(http.StatusUnsupportedMediaType, "send JSON")
			return
		}
		var body struct {
			Minutes []appMinute `json:"minutes"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
			deny(http.StatusBadRequest, "not valid JSON")
			return
		}
		if len(body.Minutes) > 600 {
			body.Minutes = body.Minutes[:600]
		}
		n := b.e.observed(body.Minutes, b.now())
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]int{"accepted": n})
	default:
		deny(http.StatusNotFound, "no such thing")
	}
}

// startBridge serves the extension on the loopback interface until the context ends. A port already taken (another user's agent on the same
// machine, say) is logged and the agent carries on without it.
func (e *endpointAgent) startBridge(ctx context.Context) {
	if !cfgEnvBool("ENDPOINT_BRIDGE", true) { // true/yes/on/1 or false/no/off/0, like every other switch
		return
	}
	port := envInt("ENDPOINT_BRIDGE_PORT", defaultBridgePort)
	ids := map[string]bool{}
	for _, id := range strings.Split(getenv("ENDPOINT_EXTENSION_IDS", ""), ",") {
		if id = strings.TrimSpace(id); id != "" {
			ids[id] = true
		}
	}
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		log.Printf("the browser extension bridge is off: %v", err)
		return
	}
	srv := &http.Server{Handler: &bridge{e: e, now: time.Now, ids: ids}, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("the browser extension bridge stopped: %v", err)
		}
	}()
	log.Printf("browser extension bridge on %s", ln.Addr())
}
