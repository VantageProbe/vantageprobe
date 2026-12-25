package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// What an agent can say about itself, so a problem on the machine shows up where people look (the
// Agents page) instead of as checks that mysteriously fail:
// whether its clock is right, whether results are piling up on disk, and whether the tools the
// checks need are there. The same questions, asked out loud with
// advice, are `agent doctor`.

var started = time.Now()

// clockSkew remembers how far this machine's clock is from the control plane's (theirs minus ours), measured on every
// request. The control plane sends its time in milliseconds (X-VantageProbe-Time); an older one, or anything in between that
// drops the header, leaves only Date, which has whole seconds.
type clockSkew struct {
	ms  atomic.Int64
	set atomic.Bool

	mu     sync.Mutex
	rtt    time.Duration // the round trip of the sample kept
	keptAt time.Time
}

// observeHeader takes the clock from a response's headers.
func (c *clockSkew) observeHeader(sent, recv time.Time, h http.Header) {
	if v, err := strconv.ParseInt(strings.TrimSpace(h.Get("X-VantageProbe-Time")), 10, 64); err == nil && v > 0 {
		c.observeMs(sent, recv, v)
		return
	}
	c.observe(sent, recv, h.Get("Date"))
}

// observeMs compares the control plane's time (Unix milliseconds) with the middle of the request. The answer can be off
// by up to half the round trip, so a slow request (a large upload) does not replace a recent quick one.
func (c *clockSkew) observeMs(sent, recv time.Time, serverMs int64) {
	rtt := recv.Sub(sent)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.set.Load() && rtt > max(2*c.rtt, 250*time.Millisecond) && recv.Sub(c.keptAt) < 5*time.Minute {
		return
	}
	mid := sent.Add(rtt / 2)
	c.ms.Store(serverMs - mid.UnixMilli())
	c.rtt, c.keptAt = rtt, recv
	c.set.Store(true)
}

func (c *clockSkew) observe(sent, recv time.Time, header string) {
	d, err := http.ParseTime(header)
	if err != nil {
		return
	}
	// Date has whole-second resolution (the server's clock is truncated), so the middle of the
	// request is compared with the middle of that second
	c.ms.Store(d.Add(500 * time.Millisecond).Sub(sent.Add(recv.Sub(sent) / 2)).Milliseconds())
	c.set.Store(true)
}

func (c *clockSkew) get() (int64, bool) { return c.ms.Load(), c.set.Load() }

// spoolStatus is how many results (and the age of the oldest) are waiting on disk for the control
// plane.
func spoolStatus(dir string) (depth int, oldestSeconds int64) {
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	var oldest time.Time
	for _, f := range files {
		st, err := os.Stat(f)
		if err != nil {
			continue
		}
		depth++
		if oldest.IsZero() || st.ModTime().Before(oldest) {
			oldest = st.ModTime()
		}
	}
	if depth > 0 {
		oldestSeconds = int64(time.Since(oldest).Seconds())
	}
	return
}

// tools reports what the checks need and this machine has.
func tools(testsDir string) map[string]bool {
	has := func(bin string) bool { _, err := exec.LookPath(bin); return err == nil }
	native, _ := nativeEngineStatus()
	return map[string]bool{
		"mtr":          has(getenv("MTR_BIN", "mtr")),
		"native_probe": native, // the built-in prober takes traces and path size, so mtr is only the fallback
		"ping":         has("ping"),
		"raw":          rawSocketOK(),
		"browser":      dirExists(testsDir) && has("npx"),
		"git":          has("git"),
	}
}

// rawSocketOK: whether ICMP can be sent. Ping, traceroute and the path measurements need it
// (NET_RAW in a container).
func rawSocketOK() bool {
	if runtime.GOOS == "windows" {
		return true
	}
	c, err := net.ListenPacket("ip4:icmp", "127.0.0.1")
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// healthReport is added to every heartbeat.
func (a *Agent) healthReport() map[string]any {
	depth, oldest := a.out.status()
	h := map[string]any{"uptime_s": int64(time.Since(started).Seconds()), "spool_depth": depth, "spool_oldest_s": oldest, "tools": tools(a.testsDir), "os": runtime.GOOS + "/" + runtime.GOARCH, "network": detectNetwork(realNetProbe())}
	if why := hostTraceProblem(realNetProbe()); why != "" {
		h["network_note"] = "traces run in the container, not on the host: " + why
	}
	if why := rootlessLimit(realNetProbe()); why != "" {
		if note, ok := h["network_note"].(string); ok {
			why = note + "; " + why
		}
		h["network_note"] = why
	}
	if ms, ok := a.skew.get(); ok {
		h["clock_skew_ms"] = ms
	}
	h["usage"] = selfMeter.report()
	h["isolation"] = isolation.report()
	return h
}

// aliveFile is touched on every heartbeat the control plane accepts; `agent healthcheck` (the
// container's HEALTHCHECK) looks at its age.
func aliveFile(spoolDir string) string { return filepath.Join(spoolDir, ".alive") }

func (a *Agent) markAlive() {
	_ = os.WriteFile(aliveFile(a.spoolDir), []byte(strconv.FormatInt(time.Now().Unix(), 10)), 0o644)
}

// healthcheck exits 0 when the agent has reached the control plane recently. It reads the file the
// running agent keeps, so it asks nothing of the network.
func healthcheck(spoolDir string, maxAge time.Duration) error {
	st, err := os.Stat(aliveFile(spoolDir))
	if err != nil {
		return errors.New("the agent has not reached the control plane yet")
	}
	if age := time.Since(st.ModTime()); age > maxAge {
		return fmt.Errorf("the agent last reached the control plane %s ago", age.Round(time.Second))
	}
	return nil
}

// ---- proxies ----

// proxyFor says which proxy a request to u goes through, by the same rules as the HTTP client:
// HTTPS_PROXY for https, HTTP_PROXY for http, nothing for
// loopback or for hosts NO_PROXY lists (exact hosts, domains and their subdomains, *.domain,
// addresses, CIDR ranges, with or without a port, or *).
func proxyFor(env func(string) string, u *url.URL) *url.URL {
	raw := firstSet(env, "HTTP_PROXY", "http_proxy")
	if u.Scheme == "https" {
		raw = firstSet(env, "HTTPS_PROXY", "https_proxy")
	}
	if raw == "" || bypassesProxy(u.Hostname(), u.Port(), firstSet(env, "NO_PROXY", "no_proxy")) {
		return nil
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	p, err := url.Parse(raw)
	if err != nil || p.Host == "" {
		return nil
	}
	return p
}

func bypassesProxy(host, port, noProxy string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	if ip != nil && ip.IsLoopback() {
		return true
	}
	for _, tok := range strings.FieldsFunc(strings.ToLower(noProxy), func(r rune) bool { return r == ',' || r == ' ' }) {
		if tok == "*" {
			return true
		}
		if _, cidr, err := net.ParseCIDR(tok); err == nil {
			if ip != nil && cidr.Contains(ip) {
				return true
			}
			continue
		}
		tokHost, tokPort := tok, ""
		if h, p, err := net.SplitHostPort(tok); err == nil {
			tokHost, tokPort = h, p
		}
		if tokPort != "" && tokPort != port {
			continue
		}
		h := strings.ToLower(host)
		tokHost = strings.TrimPrefix(strings.TrimPrefix(tokHost, "*"), ".")
		if tokHost != "" && (h == tokHost || strings.HasSuffix(h, "."+tokHost)) {
			return true
		}
	}
	return false
}

// ---- doctor ----

type Level string

const (
	LevelOK   Level = "ok"
	LevelWarn Level = "warn"
	LevelFail Level = "FAIL"
)

// Finding is one thing doctor checked.
type Finding struct {
	Level  Level
	Name   string
	Detail string
	Fix    string
}

// doctor checks what an agent needs, in order: its settings, the way to the control plane, whether
// the control plane accepts it, the machine's clock, the disk
// it keeps results on, and the tools the checks use. It makes one authenticated request (a
// heartbeat) and changes nothing else.
func doctor(ctx context.Context, env func(string) string) []Finding {
	var out []Finding
	add := func(l Level, name, detail, fix string) { out = append(out, Finding{l, name, detail, fix}) }
	cu := strings.TrimRight(env("CONTROL_URL"), "/")
	tok, _ := agentToken(env, 0)
	if cu == "" {
		add(LevelFail, "settings", "CONTROL_URL is not set", "Set CONTROL_URL to the address of the control plane, for example https://vantageprobe.example.com")
		return out
	}
	u, err := url.Parse(cu)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		add(LevelFail, "settings", fmt.Sprintf("CONTROL_URL %q is not an http or https address", cu), "Use the full address, with https:// (or http:// on a trusted network)")
		return out
	}
	if tok == "" {
		add(LevelFail, "settings", "AGENT_TOKEN is not set", "Add the agent in the interface (Agents, Add agent) and use the token it shows once")
	} else if !strings.HasPrefix(tok, "syn_") {
		add(LevelWarn, "settings", "AGENT_TOKEN does not start with syn_", "Agent tokens begin with syn_. An enrollment token (enr_) is for endpoint agents")
	} else {
		add(LevelOK, "settings", "CONTROL_URL and AGENT_TOKEN are set", "")
	}
	if u.Scheme == "http" && !isLocalHost(u.Hostname()) {
		add(LevelWarn, "settings", "the control plane is reached over plain http", "The token and results cross the network unencrypted. Put the control plane behind https")
	}
	proxy := proxyFor(env, u)
	if proxy != nil {
		add(LevelOK, "proxy", "requests to the control plane go through "+redactURL(proxy.String()), "")
	}

	host := u.Hostname()
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	if proxy == nil {
		if net.ParseIP(host) == nil {
			addrs, err := net.DefaultResolver.LookupHost(ctx, host)
			if err != nil {
				add(LevelFail, "dns", fmt.Sprintf("%s does not resolve: %v", host, shortErr(err)), "Check the name, and the DNS server this machine uses. In a container with --network host the host's resolver is used")
				return out
			}
			add(LevelOK, "dns", fmt.Sprintf("%s resolves to %s", host, strings.Join(addrs[:min(len(addrs), 2)], ", ")), "")
		}
		t0 := time.Now()
		c, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", net.JoinHostPort(host, port))
		if err != nil {
			add(LevelFail, "connect", fmt.Sprintf("cannot connect to %s:%s: %v", host, port, shortErr(err)), "Allow outbound TCP to that address and port (agents only ever call out), or set HTTPS_PROXY if this network needs a proxy")
			return out
		}
		c.Close()
		add(LevelOK, "connect", fmt.Sprintf("connected to %s:%s in %d ms", host, port, time.Since(t0).Milliseconds()), "")
	}

	client := &http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{Proxy: func(r *http.Request) (*url.URL, error) { return proxyFor(env, r.URL), nil }}}
	sent := time.Now()
	req, _ := http.NewRequestWithContext(ctx, "POST", cu+"/api/v1/agent/heartbeat", strings.NewReader(`{"version":"`+version+`","hostname":"doctor"}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	recv := time.Now()
	if err != nil {
		var ua x509.UnknownAuthorityError
		var ce *tls.CertificateVerificationError
		switch {
		case errors.As(err, &ua) || errors.As(err, &ce):
			add(LevelFail, "tls", "the control plane's certificate is not trusted: "+shortErr(err), "If it is signed by your own certificate authority, make this machine trust it: SSL_CERT_FILE, or add it to the container's CA bundle (see Operations, private CAs)")
		default:
			add(LevelFail, "control plane", "the request failed: "+shortErr(err), "Check the address, and that the control plane is running (its /healthz should answer)")
		}
		return out
	}
	resp.Body.Close()
	if u.Scheme == "https" {
		add(LevelOK, "tls", "the certificate is trusted", "")
	}
	switch resp.StatusCode {
	case http.StatusOK:
		add(LevelOK, "control plane", fmt.Sprintf("accepted the token (%d ms)", recv.Sub(sent).Milliseconds()), "")
	case http.StatusUnauthorized:
		add(LevelFail, "token", "the control plane rejected the token", "Use the token shown when the agent was added; if it was lost, choose New token on the agent. Check there is no extra space or quote in AGENT_TOKEN")
	case http.StatusForbidden:
		add(LevelFail, "token", "this agent is disabled", "Enable it on the Agents page")
	case http.StatusTooManyRequests:
		add(LevelWarn, "control plane", "the control plane is rate limiting this agent", "Wait a minute and try again; if it persists, see AGENT_RATE_PER_MIN")
	default:
		add(LevelFail, "control plane", fmt.Sprintf("answered HTTP %d", resp.StatusCode), "Is this the address of the VantageProbe control plane? A proxy or login page in front of it can answer for it")
	}
	var sk clockSkew
	sk.observeHeader(sent, recv, resp.Header)
	if ms, ok := sk.get(); ok {
		switch d := absInt(ms); {
		case d >= 300_000:
			add(LevelFail, "clock", fmt.Sprintf("this machine's clock is %s %s the control plane's", humanDuration(d), aheadOrBehind(ms)), "Fix the time (NTP). TLS certificates, sign-in codes and signed requests depend on it")
		case d >= 30_000:
			add(LevelWarn, "clock", fmt.Sprintf("this machine's clock is %s %s the control plane's", humanDuration(d), aheadOrBehind(ms)), "Enable NTP so results are timed correctly")
		default:
			add(LevelOK, "clock", "agrees with the control plane's to within a few seconds", "")
		}
	}

	spool := firstSet(env, "SPOOL_DIR")
	if spool == "" {
		spool = "spool"
	}
	if err := os.MkdirAll(spool, 0o755); err != nil {
		add(LevelFail, "spool", fmt.Sprintf("cannot use %s: %v", spool, shortErr(err)), "Make SPOOL_DIR a writable folder (a volume in a container) so results survive a lost connection")
	} else if f, err := os.CreateTemp(spool, ".doctor-"); err != nil {
		add(LevelFail, "spool", fmt.Sprintf("%s is not writable: %v", spool, shortErr(err)), "Make SPOOL_DIR a writable folder (a volume in a container) so results survive a lost connection")
	} else {
		f.Close()
		os.Remove(f.Name())
		if n, oldest := spoolStatus(spool); n > 0 {
			add(LevelWarn, "spool", fmt.Sprintf("%d result%s waiting to be delivered, the oldest for %s", n, plural(n), humanDuration(oldest*1000)), "They are sent when the control plane is reachable; if this is not going down the agent may not be running")
		} else {
			add(LevelOK, "spool", spool+" is writable and empty", "")
		}
	}

	td := firstSet(env, "TESTS_DIR")
	if td == "" {
		td = "/app/tests"
	}
	t := tools(td)
	need := func(ok bool, name, what, fix string) {
		if ok {
			add(LevelOK, name, what+" is available", "")
		} else {
			add(LevelWarn, name, what+" is missing", fix)
		}
	}
	if native, _ := nativeEngineStatus(); native && !t["ping"] {
		add(LevelOK, "ping", "ping is not installed", "Optional here: the built-in prober sends ping checks; ping is only the fallback for IPv6 targets")
	} else {
		need(t["ping"], "ping", "ping", "Install iputils-ping (or your system's ping): ping checks need it")
	}
	if native, why := nativeEngineStatus(); native {
		add(LevelOK, "path prober", "the built-in path prober is in use (mtr is the fallback)", "")
		if !t["mtr"] {
			add(LevelOK, "mtr", "mtr is not installed", "Optional here: the built-in prober does traces; mtr is only the fallback for SCTP, IPv6 and traces in the host's namespace")
		}
	} else {
		need(t["mtr"], "mtr", "mtr", "Install mtr (mtr-tiny): traceroute checks and network paths need it ("+why+", so the built-in prober is not used)")
	}
	if t["ping"] || t["mtr"] {
		need(t["raw"], "raw sockets", "permission to send ICMP", "Run as root or give the container --cap-add NET_RAW: ping and traceroute need it")
	}
	if runtime.GOOS == "linux" {
		if ok, why := sandboxProbe(); ok {
			add(LevelOK, "browser sandbox", "Chromium can run with its sandbox", "")
		} else {
			add(LevelWarn, "browser sandbox", "Chromium would run without its sandbox: "+why, "Run the agent as a user other than root (the image does) with the seccomp profile deploy/agent-seccomp.json; see docs/security.md")
		}
		if ok, why := jailProbe(); ok {
			add(LevelOK, "test isolation", "each browser test is kept apart from the others and from the agent's files", "")
		} else {
			add(LevelWarn, "test isolation", "browser tests are not kept apart: "+why, "Use a host with Linux 5.13 or later and Landlock on; set TEST_ISOLATION=on to refuse browser tests without it. See docs/security.md")
		}
	}
	need(t["browser"], "browser", "the browser test runtime", "Use the agent container image (it includes the browsers), or install Node, Playwright and the tests, and set TESTS_DIR; without it this agent cannot run browser checks")
	need(t["git"], "git", "git", "Install git to sync tests from a repository")
	if place := detectCloud(ctx); place != nil {
		add(LevelOK, "location", fmt.Sprintf("runs in %s %s (reported to the control plane for the map)", place.Provider, place.Region), "")
	}
	return out
}

func firstSet(env func(string) string, keys ...string) string {
	for _, k := range keys {
		if v := env(k); v != "" {
			return v
		}
	}
	return ""
}
func redactURL(s string) string {
	if u, err := url.Parse(s); err == nil && u.User != nil {
		u.User = url.User("…")
		return u.String()
	}
	return s
}
func isLocalHost(h string) bool {
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate())
}
func shortErr(err error) string {
	s := err.Error()
	if i := strings.LastIndex(s, ": "); i >= 0 && len(s) > 120 {
		s = s[i+2:]
	}
	return s
}
func absInt(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}
func aheadOrBehind(ms int64) string {
	if ms < 0 {
		return "ahead of"
	}
	return "behind"
}
func humanDuration(ms int64) string {
	s := (ms + 500) / 1000 // to the nearest second, so 19 min 59.8 s reads as 20 min
	switch {
	case s >= 86400:
		return fmt.Sprintf("%d days", (s+43200)/86400)
	case s >= 3600:
		m := (s + 30) / 60
		return fmt.Sprintf("%d h %d min", m/60, m%60)
	case s >= 120:
		return fmt.Sprintf("%d min", (s+30)/60)
	default:
		return fmt.Sprintf("%d s", s)
	}
}

// printDoctor writes the findings and returns the process exit code: 1 when anything failed.
func printDoctor(w func(string), fs []Finding) int {
	code := 0
	for _, f := range fs {
		w(fmt.Sprintf("%-5s %-14s %s", f.Level, f.Name, f.Detail))
		if f.Fix != "" {
			w(fmt.Sprintf("      %-14s fix: %s", "", f.Fix))
		}
		if f.Level == LevelFail {
			code = 1
		}
	}
	return code
}
