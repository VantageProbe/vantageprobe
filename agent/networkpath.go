package main

import (
	"context"
	"encoding/json"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// pathDefault says whether the network path is on for a check that does not say: it is, unless the agent was told not to (NETWORK_PATH=off), for a
// machine without mtr or raw sockets, say. A check that asks for it by name still gets it.
func pathDefault() bool {
	return !strings.EqualFold(strings.TrimSpace(getenv("NETWORK_PATH", "")), "off")
}

type pathResult struct {
	hops   []Hop
	note   string
	mp     *MultiPath
	at     time.Time
	target string
}

// measurePathFor works out the path a check's traffic takes: to its proxy when it goes through one, otherwise to its destination. It uses the
// path measured within the reuse time when there is one (see pathcache.go).
func measurePathFor(c Check, ttl time.Duration, fresh bool, now time.Time) pathResult {
	host, port := pathTarget(c)
	if px := effectiveProxy(c); px != nil && c.Type != "tcp" && c.Type != "dns" {
		// Through a proxy the traffic goes to the proxy: that is the path worth drawing.
		hops, note, _, at := pathFor("proxy|"+proxyHostPort(px), ttl, fresh, now, func() ([]Hop, string, *MultiPath) {
			h, n := proxyPath(px)
			if cfgBool(c.Config, "rdns", true) {
				nameHops(context.Background(), h)
			}
			return h, n, nil
		})
		note = strings.TrimSpace("The check goes through the proxy " + proxyHostPort(px) + ", so this is the path to the proxy. " + note)
		return pathResult{hops: hops, note: note, at: at, target: px.Hostname()}
	}
	if host == "" {
		return pathResult{}
	}
	hops, note, mp, at := pathFor("site|"+host+":"+strconv.Itoa(port), ttl, fresh, now, func() ([]Hop, string, *MultiPath) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		h, n, m := bestPath(ctx, host, port, defaultFlows("tcp"))
		if cfgBool(c.Config, "rdns", true) {
			nameHops(ctx, h)
		}
		return h, n, m
	})
	return pathResult{hops: hops, note: note, mp: mp, at: at, target: host}
}

// pathCheckTypes are the check types whose traffic goes to one host worth tracing, with the port a TCP trace to it should use when the target does not
// name one (0: the protocol is not TCP, or any port will do). The control plane keeps the same list of names (browsersettings.ts, PATH_TYPES) and a test
// compares the two, so a type cannot get a path on one side only.
var pathCheckTypes = map[string]int{
	"http": 0, "api": 0, "browser": 0, "tcp": 0, "ssl": 0, "websocket": 0,
	"ping": 0, "dns": 53, "ssh": 22, "smtp": 587, "ftp": 21, "grpc": 443, "sip": 5060, "snmp": 161, "ntp": 123, "udp": 0,
	"postgres": 5432, "mysql": 3306, "redis": 6379, "mongodb": 27017,
}

// startNetworkPath begins measuring the path of a web, API, browser, TCP, SSL or WebSocket check at once, beside the check itself, and returns what
// adds it to the result when the check is done. So the path costs a run no time of its own (it is measured while the check runs), a path measured
// recently is reused, and only a failing run, which is when the path is wanted, measures again, if what is kept is more than a minute old.
// The hops use the same shape as a traceroute check's, and the control plane draws them the same way. Turned off with network_path=false.
func startNetworkPath(c Check) func(runOutput) runOutput {
	none := func(out runOutput) runOutput { return out }
	if _, ok := pathCheckTypes[c.Type]; !ok {
		return none
	}
	if !cfgBool(c.Config, "network_path", pathDefault()) {
		return none
	}
	ttl := pathReuse(c)
	now := time.Now()
	ch := make(chan pathResult, 1)
	go func() { ch <- measurePathFor(c, ttl, false, now) }()
	return func(out runOutput) runOutput {
		r := <-ch
		if out.Result.Status != "passed" && (r.at.IsZero() || time.Since(r.at) > time.Minute) {
			r = measurePathFor(c, ttl, true, time.Now())
		}
		data := map[string]any{}
		if len(out.Result.Data) > 0 {
			_ = json.Unmarshal(out.Result.Data, &data)
		}
		if r.target != "" {
			data["path_target"] = r.target
		}
		if !r.at.IsZero() && time.Since(r.at) > 2*time.Second {
			data["path_measured_at"] = r.at.UTC().Format(time.RFC3339) // reused from an earlier run
		}
		if len(r.hops) > 0 {
			data["hops"] = r.hops
			if r.mp != nil {
				data["multipath"] = r.mp
			}
			if j := destinationJitter(r.hops); j != nil {
				data["path_jitter_ms"] = *j
			}
		}
		if r.note != "" {
			data["path_note"] = r.note
		}
		out.Result.Data = mustJSON(data)
		return out
	}
}

// withNetworkPath is startNetworkPath for a result that is already in hand.
//
//nolint:unused // a convenience for the tests that already have a result in hand
func withNetworkPath(c Check, out runOutput) runOutput { return startNetworkPath(c)(out) }

// pathTarget is the host and port the check really talks to: a URL's host with its scheme's port,
// or host:port for a TCP check.
func pathTarget(c Check) (string, int) {
	host, port := pathTargetOf(c)
	if port <= 0 {
		if p := pathCheckTypes[c.Type]; p > 0 {
			port = p
		}
	}
	return host, port
}

func isWebType(t string) bool {
	switch t {
	case "http", "api", "browser", "ssl", "websocket":
		return true
	}
	return false
}

// dnsPathHost is the name server a DNS check asks: the one it names (the first, when it compares several), or else the system's. A trace from
// the root servers asks many, so it has no single host to trace.
func dnsPathHost(c Check) string {
	if cfgBool(c.Config, "trace", false) {
		return ""
	}
	pick := cfgString(c.Config, "server", "")
	if list := strings.FieldsFunc(cfgString(c.Config, "servers", ""), func(r rune) bool { return r == ',' || r == ' ' }); len(list) > 0 {
		pick = list[0]
	}
	if pick == "" {
		pick = systemResolver()
	}
	if h, _, err := net.SplitHostPort(pick); err == nil {
		return h
	}
	return strings.Trim(pick, "[]")
}

func pathTargetOf(c Check) (string, int) {
	if c.Type == "dns" {
		return dnsPathHost(c), 53
	}
	if c.Type == "tcp" {
		if h, p, err := net.SplitHostPort(c.Target); err == nil {
			n, _ := strconv.Atoi(p)
			return h, n
		}
		return c.Target, -1
	}
	u, err := url.Parse(c.Target)
	if err != nil || u.Hostname() == "" {
		if h, p, e := net.SplitHostPort(c.Target); e == nil {
			n, _ := strconv.Atoi(p)
			return h, n
		}
		host := strings.TrimPrefix(strings.TrimPrefix(c.Target, "https://"), "http://")
		if isWebType(c.Type) {
			return host, 443
		}
		return host, -1 // the type's own port is filled in by pathTarget
	}
	var port int
	if p := u.Port(); p != "" {
		port, _ = strconv.Atoi(p)
	} else {
		switch u.Scheme {
		case "http", "ws":
			port = 80
		case "https", "wss":
			port = 443
		default:
			port = -1 // postgres://, ssh://, grpc://: the type's own port
			if isWebType(c.Type) {
				port = 443
			}
		}
	}
	return u.Hostname(), port
}
