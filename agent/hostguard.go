package main

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"
)

// An agent that runs in a container on the host's network can reach whatever listens on the host's own loopback address (a database, an admin
// port, the control plane's published port). Tracing the path from the host needs that network, so it is accepted, but a check should not
// reach those services by accident: a target that is, or resolves to, the loopback address is refused unless AGENT_ALLOW_LOOPBACK=true.
// This is a guard against mistakes and a stray target, not a security boundary: a redirect, or a name that changes its answer between this
// look and the connection, is not caught.

// typesWithoutHostTarget are the checks whose target is not a host the agent connects to.
var typesWithoutHostTarget = map[string]bool{"browser": true, "heartbeat": true, "dns": true, "bgp": true, "a2a": true, "domain": true}

// hostGuardOn says whether the guard applies: a container that shares the host's network, where loopback is the host's and not the container's.
func hostGuardOn(p netProbe) bool {
	if strings.EqualFold(strings.TrimSpace(p.getenv("AGENT_ALLOW_LOOPBACK")), "true") {
		return false
	}
	return inContainer(p) && detectNetwork(p) == netHost
}

// targetHost is the host part of a check's target: a URL, host:port, [v6]:port or a bare host.
func targetHost(target string) string {
	t := strings.TrimSpace(target)
	if strings.Contains(t, "://") {
		if u, err := url.Parse(t); err == nil {
			return u.Hostname()
		}
	}
	if h, _, err := net.SplitHostPort(t); err == nil {
		return strings.Trim(h, "[]")
	}
	return strings.Trim(t, "[]")
}

func isLoopbackIP(ip net.IP) bool { return ip.IsLoopback() || ip.IsUnspecified() }

// loopbackTarget returns the address that makes the target the host's own loopback, or "".
func loopbackTarget(ctx context.Context, target string) string {
	h := targetHost(target)
	if h == "" {
		return ""
	}
	if strings.EqualFold(h, "localhost") || strings.HasSuffix(strings.ToLower(h), ".localhost") {
		return h
	}
	if ip := net.ParseIP(h); ip != nil {
		if isLoopbackIP(ip) {
			return h
		}
		return ""
	}
	lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(lctx, h)
	if err != nil {
		return "" // not resolvable here: the check itself will say so
	}
	for _, a := range ips {
		if isLoopbackIP(a.IP) {
			return a.IP.String()
		}
	}
	return ""
}

// refuseLoopback is the error for a check that would reach the host's loopback, or nil.
func refuseLoopback(ctx context.Context, c Check, p netProbe) error {
	if typesWithoutHostTarget[c.Type] || !hostGuardOn(p) {
		return nil
	}
	if a := loopbackTarget(ctx, c.Target); a != "" {
		return fmt.Errorf("the target %q is this machine's own loopback address (%s), and this agent runs on the host's network, so it would reach the host's local services. Use the host's real address, or set AGENT_ALLOW_LOOPBACK=true on the agent to allow it", c.Target, a)
	}
	return nil
}
