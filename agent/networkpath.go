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

// foundPath is what tracing a path found.
type foundPath struct {
	hops []Hop
	note string
	mp   *MultiPath
}

// paths are the paths measured lately, by where they lead.
var paths = keeper[foundPath]{
	slots:   make(chan struct{}, max(1, envInt("MAX_CONCURRENT", 20))),
	crowded: foundPath{note: "The path was not measured: too many others were being measured at the same time."},
}

// pathToSite measures the path to a check's destination.
func pathToSite(c Check, host string, port int, window time.Duration) *measurement[foundPath] {
	return paths.get("site|"+host+":"+strconv.Itoa(port), window, func() (foundPath, bool) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		h, n, m := bestPath(ctx, host, port, defaultFlows("tcp"))
		if cfgBool(c.Config, "rdns", true) {
			nameHops(ctx, h)
		}
		return foundPath{h, n, m}, len(h) > 0
	})
}

// pathToProxy measures the path to a proxy.
func pathToProxy(c Check, px *url.URL, window time.Duration) *measurement[foundPath] {
	return paths.get("proxy|"+proxyHostPort(px), window, func() (foundPath, bool) {
		h, n := proxyPath(px)
		if cfgBool(c.Config, "rdns", true) {
			nameHops(context.Background(), h)
		}
		return foundPath{hops: h, note: n}, len(h) > 0
	})
}

// pathCheckTypes are the check types whose traffic goes to one host worth tracing, with the port a TCP trace to it should use when the target does not
// name one (0: the protocol is not TCP, or any port will do). The control plane keeps the same list of names (browsersettings.ts, PATH_TYPES) and a test
// compares the two, so a type cannot get a path on one side only.
var pathCheckTypes = map[string]int{
	"http": 0, "api": 0, "browser": 0, "tcp": 0, "ssl": 0, "websocket": 0,
	"ping": 0, "dns": 53, "ssh": 22, "smtp": 587, "ftp": 21, "grpc": 443, "sip": 5060, "snmp": 161, "ntp": 123, "udp": 0,
	"postgres": 5432, "mysql": 3306, "redis": 6379, "mongodb": 27017,
}

// runNetwork is what is measured about the network for one run: the path of its traffic and, when it goes through a proxy, how that does.
//
// Measuring begins with the check and goes on beside it, a measurement made recently is reused, and only a failing run, which is when it is
// wanted, asks for one from the last minute. What is not there when the run is over follows later: the run does not wait for it.
type runNetwork struct {
	c      Check
	window time.Duration
	began  time.Time

	target string                                             // where the path leads; empty when it is not wanted
	about  string                                             // what is said about it whatever is found
	ask    func(window time.Duration) *measurement[foundPath] // for the path
	path   *measurement[foundPath]
}

// startNetwork begins measuring. The path is left out with network_path=false, the proxy with proxy_metrics=false.
func startNetwork(c Check) *runNetwork {
	n := &runNetwork{c: c, window: pathReuse(c), began: time.Now()}
	px := effectiveProxy(c)
	if px != nil && measuresProxy(c) {
		n.askProxy(px, n.window) // it will be there, or on its way, when the run is over
	}
	if _, ok := pathCheckTypes[c.Type]; !ok || !cfgBool(c.Config, "network_path", pathDefault()) {
		return n
	}
	host, port := pathTarget(c)
	switch {
	case px != nil && c.Type != "tcp" && c.Type != "dns":
		// Through a proxy the traffic goes to the proxy: that is the path worth drawing.
		n.target = px.Hostname()
		n.about = "The check goes through the proxy " + proxyHostPort(px) + ", so this is the path to the proxy."
		n.ask = func(window time.Duration) *measurement[foundPath] { return pathToProxy(c, px, window) }
	case host != "":
		n.target = host
		n.ask = func(window time.Duration) *measurement[foundPath] { return pathToSite(c, host, port, window) }
	default:
		return n
	}
	n.path = n.ask(n.window)
	return n
}

// finish adds what is known to the data of a run that is over, in the shape of a traceroute check's, so the control plane draws both the same
// way. What is not known yet becomes the late part of the result.
func (n *runNetwork) finish(out runOutput) runOutput {
	over, window := time.Now(), n.window
	data := map[string]any{}
	if len(out.Result.Data) > 0 {
		_ = json.Unmarshal(out.Result.Data, &data)
	}
	if out.Result.Status != "passed" {
		window = min(window, pathOfFailure)
	}
	var waits []<-chan struct{}
	var fill []func(map[string]any)
	touched := false
	if px := n.proxySection(data, window); px != nil {
		touched = true
		if px.ready() {
			data["proxy"] = px.section()
		} else {
			data["proxy"] = proxyStats{Used: true, Address: px.addr, Note: px.note}
			waits = append(waits, px.waits()...)
			fill = append(fill, func(d map[string]any) { d["proxy"] = px.section() })
		}
	}
	if n.path != nil {
		touched = true
		if n.path.ready() && !n.path.serves(window) {
			n.path = n.ask(window)
		}
		add := func(d map[string]any) { n.addPath(d, over) }
		if data["path_target"] = n.target; n.path.ready() {
			add(data)
		} else {
			waits, fill = append(waits, n.path.done), append(fill, add)
		}
	}
	if touched {
		out.Result.Data = mustJSON(data)
	}
	if len(waits) > 0 {
		out.Result.late = &late{waits: waits, facts: func() map[string]any {
			d := map[string]any{}
			for _, f := range fill {
				f(d)
			}
			return d
		}}
	}
	return out
}

// addPath puts the path into the data of a run, once it is there. It says when it was measured if that was not during the run.
func (n *runNetwork) addPath(d map[string]any, over time.Time) {
	at, p := n.path.at, n.path.val
	d["path_target"] = n.target
	if at.Before(n.began.Add(-2*time.Second)) || at.After(over.Add(2*time.Second)) {
		d["path_measured_at"] = at.UTC().Format(time.RFC3339)
	}
	if len(p.hops) > 0 {
		d["hops"] = p.hops
		if p.mp != nil {
			d["multipath"] = p.mp
		}
		if j := destinationJitter(p.hops); j != nil {
			d["path_jitter_ms"] = *j
		}
	}
	if note := strings.TrimSpace(n.about + " " + p.note); note != "" {
		d["path_note"] = note
	}
}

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
