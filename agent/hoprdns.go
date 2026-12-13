package main

import (
	"context"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"
)

// Private routers can only be named from inside the network they sit in, and the agent is the one machine that is there: the control plane
// cannot ask the office resolver about 10.1.2.3. So after a trace the agent looks up the reverse (PTR) name of every private address on the path,
// with the resolver this machine uses, and sends the names with the hops. Public routers are named by the control plane.
const (
	hopNameTimeout = 1500 * time.Millisecond // per address; a resolver that is slow must not hold a result back
	hopNameBudget  = 4 * time.Second         // for all of a path
	hopNameWorkers = 8
)

// lookupPTR is the reverse lookup, replaced in tests.
var lookupPTR = func(ctx context.Context, ip string) ([]string, error) {
	return net.DefaultResolver.LookupAddr(ctx, ip)
}

// privateHop reports whether ip is an address no public resolver can name: private, loopback, link-local or shared (carrier-grade NAT) space.
// It matches the control plane's list.
func privateHop(ip string) bool {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	a = a.Unmap()
	return a.IsPrivate() || a.IsLoopback() || a.IsLinkLocalUnicast() || netip.MustParsePrefix("100.64.0.0/10").Contains(a)
}

// nameOf is the first reverse name found for ip, without the trailing dot; empty when there is none.
func nameOf(ctx context.Context, ip string) string {
	ctx, cancel := context.WithTimeout(ctx, hopNameTimeout)
	defer cancel()
	names, err := lookupPTR(ctx, ip)
	if err != nil || len(names) == 0 {
		return ""
	}
	return strings.TrimSuffix(strings.TrimSpace(names[0]), ".")
}

// nameHops fills RDNS on the hops (and alternative routers) whose address is private. Lookups run side by side and stop at hopNameBudget, so
// a path is never held up by a resolver that does not answer; addresses with no name stay empty.
func nameHops(ctx context.Context, hops []Hop) {
	var ips []string
	seen := map[string]bool{}
	add := func(ip string) {
		if privateHop(ip) && !seen[ip] {
			seen[ip] = true
			ips = append(ips, ip)
		}
	}
	for _, h := range hops {
		if h.IP != nil {
			add(*h.IP)
		}
		for _, a := range h.Alts {
			add(a.IP)
		}
	}
	if len(ips) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, hopNameBudget)
	defer cancel()
	names := map[string]string{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, hopNameWorkers)
	for _, ip := range ips {
		wg.Add(1)
		sem <- struct{}{}
		go func(ip string) {
			defer wg.Done()
			defer func() { <-sem }()
			if n := nameOf(ctx, ip); n != "" {
				mu.Lock()
				names[ip] = n
				mu.Unlock()
			}
		}(ip)
	}
	wg.Wait()
	for i := range hops {
		if hops[i].IP != nil {
			hops[i].RDNS = names[*hops[i].IP]
		}
		for j := range hops[i].Alts {
			hops[i].Alts[j].RDNS = names[hops[i].Alts[j].IP]
		}
	}
}
