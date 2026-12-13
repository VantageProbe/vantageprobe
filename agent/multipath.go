package main

import (
	"context"
	"math/rand"
	"sort"
	"sync"
)

// Routers that spread traffic over several equal links choose a link from a hash of the addresses
// and ports in each packet, so two
// connections to the same server can take different routes, and a fault on one link hurts only the
// connections that hash onto it. A
// trace sends all its probes from one source port and sees one route. Probing from several source
// ports (flows) finds the others.

const (
	maxFlows        = 16 // flows one check may probe
	extraFlowCycles = 4  // probes per hop on each flow after the first; the first flow keeps the check's own cycle count
	flowParallel    = 4  // flows probed at the same time
)

// HopAlt is one router that answered at a hop number, with how many flows reached it and what they
// saw.
type HopAlt struct {
	IP      string  `json:"ip"`
	Flows   int     `json:"flows"`
	LossPct float64 `json:"loss_pct"`
	AvgMs   float64 `json:"avg_ms"`
	RDNS    string  `json:"rdns,omitempty"`
}

// FlowPath is one distinct route and the flows that took it. IPs is one entry per hop number, nil
// where no router answered.
type FlowPath struct {
	Flows   int       `json:"flows"`
	IPs     []*string `json:"ips"`
	Reached bool      `json:"reached"`
	LossPct float64   `json:"loss_pct"` // loss at the last hop that answered
	AvgMs   float64   `json:"avg_ms"`
}

// MultiPath is what probing several flows found.
type MultiPath struct {
	Flows    int        `json:"flows"`    // flows that gave a usable trace
	Failed   int        `json:"failed"`   // flows that could not be measured
	Paths    []FlowPath `json:"paths"`    // distinct routes, most used first
	Diverged bool       `json:"diverged"` // more than one route
	Broken   int        `json:"broken"`   // flows that did not reach the destination while another did
}

// flowsVary reports whether the protocol lets a source port steer a probe. Echo requests carry no
// port.
func flowsVary(protocol string) bool { return protocol == "tcp" || protocol == "udp" }

// defaultFlows is how many flows a path trace uses when the check does not say: three over TCP or UDP, so equal-cost routes show up within one
// run, and one over ICMP, which cannot vary the route.
func defaultFlows(protocol string) int {
	if flowsVary(protocol) {
		return 3
	}
	return 1
}

// measureFlows traces the path and, when flows > 1, repeats it from other source ports and merges
// what they found into the hops.
func measureFlows(ctx context.Context, target, protocol string, port, cycles, flows int) ([]Hop, *MultiPath, error) {
	if flows <= 1 {
		hops, err := measurePath(ctx, target, protocol, port, cycles)
		return hops, nil, err
	}
	base := 33000 + rand.Intn(25000)
	results := make([][]Hop, flows)
	errs := make([]error, flows)
	sem := make(chan struct{}, flowParallel)
	var wg sync.WaitGroup
	for i := 0; i < flows; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			c := cycles
			if i > 0 {
				c = extraFlowCycles
				if cycles < c {
					c = cycles
				}
			}
			results[i], errs[i] = measureFlow(ctx, target, protocol, port, c, base+i)
		}(i)
	}
	wg.Wait()
	main := primaryFlow(results, errs)
	if main < 0 { // not one flow gave a path
		return nil, nil, errs[0]
	}
	var others [][]Hop
	failed := 0
	for i := range results {
		if i == main {
			continue
		}
		if errs[i] != nil {
			failed++
			continue
		}
		others = append(others, results[i])
	}
	hops, mp := mergeFlows(results[main], others)
	mp.Failed = failed
	return hops, &mp, nil
}

// primaryFlow picks the flow whose trace is drawn as the path: the one that got the most routers to answer (the first of equals), so a flow that
// happened to take a broken branch does not stand for the whole path. -1 when no flow gave one.
func primaryFlow(results [][]Hop, errs []error) int {
	best := -1
	for i := range results {
		if errs[i] != nil {
			continue
		}
		if best < 0 || answeredHops(results[i]) > answeredHops(results[best]) {
			best = i
		}
	}
	return best
}

// mergeFlows combines the first flow's hops with the traces of the other flows. A hop that more
// than one router answered at gets Alts.
// Routes are compared at the hop numbers every flow answered at, so a router that is silent on some
// flows does not count as a
// different route.
func mergeFlows(first []Hop, others [][]Hop) ([]Hop, MultiPath) {
	all := append([][]Hop{first}, others...)
	mp := MultiPath{Flows: len(all)}

	at := func(f []Hop, n int) *Hop {
		for i := range f {
			if f[i].Hop == n {
				return &f[i]
			}
		}
		return nil
	}

	type seen struct {
		flows        int
		loss, avgSum float64
		avgN         int
	}
	silent := map[int]bool{} // hop numbers where some flow got no answer
	merged := make([]Hop, len(first))
	copy(merged, first)
	for i := range merged {
		n := merged[i].Hop
		by := map[string]*seen{}
		var order []string
		for _, f := range all {
			h := at(f, n)
			if h == nil || h.IP == nil {
				silent[n] = true
				continue
			}
			s := by[*h.IP]
			if s == nil {
				s = &seen{}
				by[*h.IP] = s
				order = append(order, *h.IP)
			}
			s.flows++
			s.loss += h.LossPct
			if h.AvgMs > 0 {
				s.avgSum += h.AvgMs
				s.avgN++
			}
		}
		if len(by) < 2 {
			continue
		}
		alts := make([]HopAlt, 0, len(by))
		for _, ip := range order {
			s := by[ip]
			a := HopAlt{IP: ip, Flows: s.flows, LossPct: round1(s.loss / float64(s.flows))}
			if s.avgN > 0 {
				a.AvgMs = round1(s.avgSum / float64(s.avgN))
			}
			alts = append(alts, a)
		}
		sort.SliceStable(alts, func(a, b int) bool { return alts[a].Flows > alts[b].Flows })
		merged[i].Alts = alts
	}

	// distinct routes
	type group struct {
		FlowPath
		key string
	}
	var groups []*group
	byKey := map[string]*group{}
	for _, f := range all {
		key := ""
		ips := make([]*string, len(first))
		for i, h := range first {
			x := at(f, h.Hop)
			if x != nil && x.IP != nil {
				ips[i] = x.IP
				if !silent[h.Hop] {
					key += *x.IP + ">"
				}
			}
		}
		g := byKey[key]
		if g == nil {
			g = &group{key: key}
			g.IPs = ips
			// the destination is the last hop mtr lists: a trace that stopped short ends in routers
			// that never answered
			if last := finalHop(f); last != nil {
				g.Reached = last.IP != nil && last.LossPct < 100
				g.LossPct = last.LossPct
				g.AvgMs = last.AvgMs
			}
			byKey[key] = g
			groups = append(groups, g)
		}
		g.Flows++
	}
	sort.SliceStable(groups, func(a, b int) bool { return groups[a].Flows > groups[b].Flows })
	anyReached := false
	for _, g := range groups {
		mp.Paths = append(mp.Paths, g.FlowPath)
		if g.Reached {
			anyReached = true
		}
	}
	mp.Diverged = len(groups) > 1
	if anyReached {
		for _, g := range groups {
			if !g.Reached {
				mp.Broken += g.Flows
			}
		}
	}
	return merged, mp
}

func finalHop(f []Hop) *Hop {
	var last *Hop
	for i := range f {
		if last == nil || f[i].Hop > last.Hop {
			last = &f[i]
		}
	}
	return last
}
