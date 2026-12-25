package main

import (
	"context"
	"encoding/json"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Network measurements to the proxy. When a web check (http, api or browser) goes through a proxy,
// the check's own timings say how the
// whole path performed; this says how the first hop did: the proxy itself. A burst of TCP
// connections to the proxy's address gives loss,
// latency and jitter, so a slow page can be told apart from a slow or lossy proxy. TCP is used
// because it is the path the check
// really takes and works where ICMP is filtered. Enabled per check with proxy_metrics. A probe that
// has not connected within
// proxy_probe_timeout_ms (default 900, under the 1 s at which the kernel resends a lost SYN) counts
// as lost: with a longer wait,
// packet loss would show up as latency, never as loss.

type proxyStats struct {
	Used     bool    `json:"used"`
	Address  string  `json:"address,omitempty"`
	Sent     int     `json:"sent,omitempty"`
	Received int     `json:"received,omitempty"`
	LossPct  float64 `json:"loss_pct,omitempty"`
	MinMs    float64 `json:"min_ms,omitempty"`
	AvgMs    float64 `json:"avg_ms,omitempty"`
	MaxMs    float64 `json:"max_ms,omitempty"`
	JitterMs float64 `json:"jitter_ms,omitempty"`
	Method   string  `json:"method,omitempty"`
	Error    string  `json:"error,omitempty"`
	Reason   string  `json:"reason,omitempty"`
	Hops     []Hop   `json:"hops,omitempty"`
	PathNote string  `json:"path_note,omitempty"`
	Note     string  `json:"note,omitempty"` // when only some of the run's requests used the proxy: which did and which did not
}

// MarshalJSON leaves out what was not measured, but not what was measured and is 0: no loss is the best of answers.
func (s proxyStats) MarshalJSON() ([]byte, error) {
	type plain proxyStats
	out := struct {
		plain
		Received *int     `json:"received,omitempty"`
		LossPct  *float64 `json:"loss_pct,omitempty"`
		AvgMs    *float64 `json:"avg_ms,omitempty"`
		JitterMs *float64 `json:"jitter_ms,omitempty"`
	}{plain: plain(s)}
	if s.Sent > 0 {
		out.Received, out.LossPct = &s.Received, &s.LossPct
	}
	if s.Received > 0 {
		out.AvgMs = &s.AvgMs
	}
	if s.Received > 1 {
		out.JitterMs = &s.JitterMs
	}
	return json.Marshal(out)
}

// effectiveProxy is the proxy a web check will actually use for its target: the check's own choice,
// else the agent's environment,
// honouring NO_PROXY. Nil means a direct connection.
func effectiveProxy(c Check) *url.URL {
	if c.Type == "browser" {
		p, _, _ := browserNet(c)
		if p == "" {
			return nil
		}
		u, err := url.Parse(p)
		if err != nil || u.Host == "" {
			return nil
		}
		return u
	}
	pf, err := proxyFunc(proxyChoice(c))
	if err != nil || pf == nil { // an invalid choice or "direct"
		return nil
	}
	req, err := http.NewRequest(http.MethodGet, c.Target, nil)
	if err != nil {
		return nil
	}
	u, _ := pf(req)
	return u
}

func proxyHostPort(u *url.URL) string {
	port := u.Port()
	if port == "" {
		switch u.Scheme {
		case "https":
			port = "443"
		case "socks5", "socks5h":
			port = "1080"
		default:
			port = "80"
		}
	}
	return net.JoinHostPort(u.Hostname(), port)
}

type dialFunc func(ctx context.Context, addr string) (time.Duration, error)

func tcpDial(timeout time.Duration) dialFunc {
	return func(ctx context.Context, addr string) (time.Duration, error) {
		d := net.Dialer{Timeout: timeout}
		start := time.Now()
		c, err := d.DialContext(ctx, "tcp", addr)
		rtt := time.Since(start)
		if err != nil {
			return 0, err
		}
		_ = c.Close()
		return rtt, nil
	}
}

// probeProxy makes n connections gap apart and summarises them. Jitter is the mean absolute
// difference between consecutive round trips.
func probeProxy(ctx context.Context, addr string, n int, gap time.Duration, dial dialFunc) proxyStats {
	st := proxyStats{Used: true, Address: addr, Sent: n, Method: "tcp"}
	var rtts []float64
	var lastErr error
	for i := 0; i < n; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				st.Sent = i
				i = n
			case <-time.After(gap):
			}
			if i >= n {
				break
			}
		}
		rtt, err := dial(ctx, addr)
		if err != nil {
			lastErr = err
			continue
		}
		rtts = append(rtts, float64(rtt.Microseconds())/1000)
	}
	st.Received = len(rtts)
	if st.Sent > 0 {
		st.LossPct = round1(100 * float64(st.Sent-st.Received) / float64(st.Sent))
	}
	if len(rtts) == 0 {
		if lastErr != nil {
			st.Error = lastErr.Error()
		}
		return st
	}
	st.MinMs, st.MaxMs = rtts[0], rtts[0]
	sum, diff := 0.0, 0.0
	for i, r := range rtts {
		sum += r
		st.MinMs, st.MaxMs = math.Min(st.MinMs, r), math.Max(st.MaxMs, r)
		if i > 0 {
			diff += math.Abs(r - rtts[i-1])
		}
	}
	st.AvgMs = round2(sum / float64(len(rtts)))
	if len(rtts) > 1 {
		st.JitterMs = round2(diff / float64(len(rtts)-1))
	}
	st.MinMs, st.MaxMs = round2(st.MinMs), round2(st.MaxMs)
	return st
}

func round2(f float64) float64 { return math.Round(f*100) / 100 }

// measuresProxy is whether the network to a check's proxy is measured, when it goes through one. It is, unless proxy_metrics=false.
func measuresProxy(c Check) bool {
	return (c.Type == "http" || c.Type == "api" || c.Type == "browser") && cfgBool(c.Config, "proxy_metrics", true)
}

// proxies are the proxies measured lately, by address.
var proxies keeper[proxyStats]

// proxyRun is what a run says about its proxy.
type proxyRun struct {
	addr, note string
	stats      *measurement[proxyStats] // nil when there is no proxy
	path       *measurement[foundPath]  // nil when it is not wanted (proxy_path=false)
}

// askProxy asks for the measurements of a proxy.
func (n *runNetwork) askProxy(u *url.URL, window time.Duration) *proxyRun {
	c, addr := n.c, proxyHostPort(u)
	p := &proxyRun{addr: addr}
	p.stats = proxies.get(addr, window, func() (proxyStats, bool) {
		probes := clampInt(cfgInt(c.Config, "proxy_probes", 10), 3, 30)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second) // its own budget: the check may have used up its own
		defer cancel()
		return probeProxy(ctx, addr, probes, 150*time.Millisecond, tcpDial(time.Duration(clampInt(cfgInt(c.Config, "proxy_probe_timeout_ms", 900), 100, 5000))*time.Millisecond)), true
	})
	if cfgBool(c.Config, "proxy_path", true) {
		p.path = pathToProxy(c, u, window)
	}
	return p
}

// proxySection asks for what goes into the "proxy" section of a finished run's data. It is automatic: when the check went through a proxy (its
// own, or the agent's), the network to it is measured and its path traced; when it did not, there is no section and nothing to turn on.
func (n *runNetwork) proxySection(data map[string]any, window time.Duration) *proxyRun {
	if !measuresProxy(n.c) {
		return nil
	}
	u := effectiveProxy(n.c)
	// what the run did settles it: a redirect can lead to a host that goes through the proxy when the first address did not (or the other way round),
	// so the proxy the requests really used is measured, and the answer here cannot disagree with the timings and the exchange of the same run
	used, note := proxyOfRun(data)
	if used != "" && (u == nil || proxyHostPort(u) != used) {
		u = &url.URL{Scheme: "http", Host: used}
	}
	switch {
	case u != nil:
		p := n.askProxy(u, window)
		p.note = note
		return p
	case cfgBool(n.c.Config, "proxy_metrics", false):
		return &proxyRun{note: note}
	}
	return nil // no proxy in effect and nobody asked by name: nothing to measure, nothing to say
}

func (p *proxyRun) waits() (w []<-chan struct{}) {
	if p.stats != nil {
		w = append(w, p.stats.done)
	}
	if p.path != nil {
		w = append(w, p.path.done)
	}
	return w
}

func (p *proxyRun) ready() bool { return (&late{waits: p.waits()}).ready() }

// section is what the run says, once all of it is there.
func (p *proxyRun) section() proxyStats {
	if p.stats == nil {
		return proxyStats{Reason: "no proxy is in effect for this check, so there is nothing to measure", Note: p.note}
	}
	st := p.stats.val
	if p.path != nil {
		st.Hops, st.PathNote = p.path.val.hops, p.path.val.note
	}
	st.Note = p.note
	return st
}

// proxyPath traces the route to the proxy's own port (the traffic's real path); see bestPath for
// how the method is chosen.
func proxyPath(u *url.URL) ([]Hop, string) {
	host, port := u.Hostname(), 0
	if _, p, err := net.SplitHostPort(proxyHostPort(u)); err == nil {
		port, _ = strconv.Atoi(p)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	hops, note, _ := bestPath(ctx, host, port, 1)
	return hops, note
}

// answeredHops counts the hops that replied.
func answeredHops(h []Hop) int {
	n := 0
	for _, x := range h {
		if x.IP != nil {
			n++
		}
	}
	return n
}

// bestPath traces the route over TCP to the real port first: it is the path the traffic takes and it gets through filters. With flows above one,
// several source ports are traced so equal-cost routes show within one run; mp holds what they found. Many networks answer a TCP trace only from the last
// hop or two, which draws "this host, then the target" with the routers missing. When fewer than three hops answered, ICMP and UDP are tried as
// well and the trace that shows the most routers wins (TCP on a tie). The note says which method produced the path whenever it was not plain TCP.
func bestPath(ctx context.Context, host string, port, flows int) (hops []Hop, note string, mp *MultiPath) {
	tcp, tmp, terr := measureFlows(ctx, host, "tcp", port, 5, flows)
	if terr == nil && answeredHops(tcp) >= 3 {
		return tcp, "", tmp
	}
	best, bestName, bestN := tcp, "TCP", answeredHops(tcp)
	for _, m := range []struct{ proto, name string }{{"icmp", "ICMP"}, {"udp", "UDP"}} {
		if ctx.Err() != nil {
			break
		}
		h, err := measurePath(ctx, host, m.proto, -1, 5)
		if err != nil {
			continue
		}
		if n := answeredHops(h); n > bestN {
			best, bestName, bestN = h, m.name, n
		}
	}
	switch {
	case bestN == 0 && terr != nil:
		return nil, "the path could not be traced: " + terr.Error(), nil
	case bestN == 0:
		return best, "no hop answered, so only the destination is known", tmp
	case bestName != "TCP":
		return best, "traced with " + bestName + " (a TCP trace showed fewer routers on the way)", nil
	case bestN < 3:
		return best, "Only the first hops and the destination answered; the routers in between do not reply to probes from this agent.", tmp
	}
	return best, "", tmp
}

// proxyOfRun reads which proxy a finished run's requests really went through: the last request's (proxy_addr) or, failing that, the latest redirect hop
// that used one. The note says which requests used it when some did not, so a run that started direct and was redirected through the proxy (or the
// reverse) is described as it happened.
func proxyOfRun(data map[string]any) (addr, note string) {
	final, _ := data["proxy_addr"].(string)
	type request struct{ host, via string }
	var reqs []request
	hostOf := func(raw string) string {
		if u, err := url.Parse(raw); err == nil {
			return u.Host
		}
		return ""
	}
	lastTo := ""
	if r, ok := data["redirects"].(map[string]any); ok {
		list, _ := r["hops"].([]any)
		for _, h := range list {
			m, _ := h.(map[string]any)
			from, _ := m["from"].(string)
			via, _ := m["via"].(string)
			if via != "" {
				addr = via
			}
			reqs = append(reqs, request{hostOf(from), via})
			lastTo, _ = m["to"].(string)
		}
	}
	finalURL, _ := data["url"].(string)
	if lastTo != "" {
		finalURL = lastTo
	}
	reqs = append(reqs, request{hostOf(finalURL), final})
	if final != "" {
		addr = final
	}
	var through, direct []string
	for _, r := range reqs {
		if r.host == "" {
			continue
		}
		if r.via != "" {
			through = append(through, r.host)
		} else {
			direct = append(direct, r.host)
		}
	}
	if len(through) > 0 && len(direct) > 0 {
		note = "Only some of this run's requests used the proxy: " + strings.Join(dedupe(through), ", ") + " through it, " + strings.Join(dedupe(direct), ", ") + " directly."
	}
	return addr, note
}

func dedupe(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}
