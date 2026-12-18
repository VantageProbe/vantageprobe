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

// Destinations a check may never reach, whatever the agent's network. Link-local addresses (169.254.0.0/16, fe80::/10) are where
// cloud instances keep their credentials: a check author who can aim an agent at the metadata service could read the node's identity,
// so they are refused unless AGENT_ALLOW_LINK_LOCAL=true. AGENT_DENY_TARGETS adds more: a comma separated list of CIDR ranges and
// addresses (10.0.0.0/8, 192.0.2.7). Like the loopback guard this looks at the address the target resolves to when the check starts;
// a redirect, or a name that changes its answer afterwards, is not caught, so it complements an egress firewall and does not replace one.
func deniedNets(p netProbe) []*net.IPNet {
	var out []*net.IPNet
	if !strings.EqualFold(strings.TrimSpace(p.getenv("AGENT_ALLOW_LINK_LOCAL")), "true") {
		for _, c := range []string{"169.254.0.0/16", "fe80::/10"} {
			_, n, _ := net.ParseCIDR(c)
			out = append(out, n)
		}
	}
	out = append(out, parseNets(p.getenv("AGENT_DENY_TARGETS"))...)
	return out
}

// parseNets reads a comma separated list of CIDR ranges and single addresses; anything else is skipped.
func parseNets(list string) []*net.IPNet {
	var out []*net.IPNet
	for _, f := range strings.Split(list, ",") {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if !strings.Contains(f, "/") {
			if ip := net.ParseIP(f); ip != nil {
				if ip.To4() != nil {
					f += "/32"
				} else {
					f += "/128"
				}
			}
		}
		if _, n, err := net.ParseCIDR(f); err == nil {
			out = append(out, n)
		}
	}
	return out
}

// deniedTarget returns the address that puts the target in a denied range, and that range, or "".
func deniedTarget(ctx context.Context, target string, nets []*net.IPNet) (string, string) {
	h := targetHost(target)
	if h == "" || len(nets) == 0 {
		return "", ""
	}
	var ips []net.IP
	if ip := net.ParseIP(h); ip != nil {
		ips = []net.IP{ip}
	} else {
		lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		addrs, err := net.DefaultResolver.LookupIPAddr(lctx, h)
		if err != nil {
			return "", "" // not resolvable here: the check itself will say so
		}
		for _, a := range addrs {
			ips = append(ips, a.IP)
		}
	}
	for _, ip := range ips {
		for _, n := range nets {
			if n.Contains(ip) {
				return ip.String(), n.String()
			}
		}
	}
	return "", ""
}

// refuseDenied is the error for a check aimed at a denied destination, or nil.
func refuseDenied(ctx context.Context, c Check, p netProbe) error {
	if typesWithoutHostTarget[c.Type] {
		return nil
	}
	if a, n := deniedTarget(ctx, c.Target, deniedNets(p)); a != "" {
		return fmt.Errorf("the target %q resolves to %s, which is in %s: this agent refuses checks to that range (AGENT_ALLOW_LINK_LOCAL, AGENT_DENY_TARGETS)", c.Target, a, n)
	}
	return nil
}

// AGENT_ALLOW_TARGETS turns the guard around for an agent that sits in a sensitive network: when it is set, a check may only reach what
// it lists, a comma separated mix of CIDR ranges, addresses, host names (example.com) and host name suffixes (*.example.com). A target
// passes if its name matches a listed name, or if every address it resolves to is inside a listed range. Everything else is refused. The
// same limits as the deny list apply (looked at when the check starts; a redirect is not caught), so it complements an egress firewall.
func allowedTargets(p netProbe) (nets []*net.IPNet, names []string, on bool) {
	list := strings.TrimSpace(p.getenv("AGENT_ALLOW_TARGETS"))
	if list == "" {
		return nil, nil, false
	}
	nets = parseNets(list)
	for _, f := range strings.Split(list, ",") {
		f = strings.ToLower(strings.TrimSpace(f))
		if f == "" || strings.Contains(f, "/") || net.ParseIP(f) != nil {
			continue
		}
		names = append(names, f)
	}
	return nets, names, true
}

func nameAllowed(host string, names []string) bool {
	h := strings.ToLower(host)
	for _, n := range names {
		if h == n || (strings.HasPrefix(n, "*.") && strings.HasSuffix(h, n[1:])) {
			return true
		}
	}
	return false
}

// refuseNotAllowed is the error for a check aimed outside AGENT_ALLOW_TARGETS, or nil when the list is not set.
func refuseNotAllowed(ctx context.Context, c Check, p netProbe) error {
	nets, names, on := allowedTargets(p)
	if !on || typesWithoutHostTarget[c.Type] {
		return nil
	}
	h := targetHost(c.Target)
	if h == "" || nameAllowed(h, names) {
		return nil
	}
	var ips []net.IP
	if ip := net.ParseIP(h); ip != nil {
		ips = []net.IP{ip}
	} else {
		lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		addrs, err := net.DefaultResolver.LookupIPAddr(lctx, h)
		if err != nil {
			// Not resolvable here, so nothing can be reached by it; the check will report the lookup failure itself.
			return nil
		}
		for _, a := range addrs {
			ips = append(ips, a.IP)
		}
	}
	for _, ip := range ips {
		ok := false
		for _, n := range nets {
			if n.Contains(ip) {
				ok = true
				break
			}
		}
		if !ok {
			return fmt.Errorf("the target %q resolves to %s, which is not in this agent's AGENT_ALLOW_TARGETS: the agent only runs checks to the destinations that list names", c.Target, ip)
		}
	}
	return nil
}
