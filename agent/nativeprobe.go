package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The built-in path prober. It sends the same kind of probes mtr does (one per hop per round, ICMP echo, UDP or TCP SYN with a rising TTL)
// and builds the same hop table, but in-process: no mtr to install, no child process, and on Linux the kernel's own send and receive
// timestamps instead of a clock read after a thread wakes. It runs where raw sockets are allowed; anywhere else (other systems, a container
// without CAP_NET_RAW, traces in the host's network namespace, SCTP, IPv6) the agent keeps using mtr. See nativeEngine.

// probeEvent is one thing a transport heard.
type probeEvent struct {
	id       uint16 // the probe it answers (round and TTL)
	from     net.IP // who answered
	atTarget bool   // the answer came from the destination (echo reply, port unreachable, SYN-ACK or reset)
	rxNs     int64  // when it arrived, ns since the epoch: the kernel's stamp when there is one, else the clock after the read
	echo     bool   // the answer is an ICMP echo reply (not an error from a router or the destination)
	txNs     int64  // not an answer: the kernel's send time for probe id (rxNs is 0)
}

// destSender is implemented by a transport that can send a probe to the destination from a source port of its own (TCP: see linuxTransport).
type destSender interface {
	sendToDest(ttl int, id uint16) (txNs int64, err error)
}

// probeTransport sends probes and hears answers. The Linux one uses raw sockets; tests use a fake.
type probeTransport interface {
	// send puts one probe with this TTL on the wire and returns when it was sent, as read from the clock.
	send(ttl int, id uint16) (txNs int64, err error)
	// next waits until deadline for the next event; ok is false when the time ran out.
	next(deadline time.Time) (ev probeEvent, ok bool, err error)
	// kernelStamps says whether send and arrival times come from the kernel.
	kernelStamps() bool
	close()
}

// traceOpts is how one flow is traced.
type traceOpts struct {
	cycles   int           // probes per hop
	maxTTL   int           // furthest hop to try
	interval time.Duration // between rounds; routers answer about one probe a second per hop, so this stays near mtr's 1 s
	timeout  time.Duration // how long to wait for the last round's answers
}

const (
	maxNativeCycles = 500 // probe ids are round*64+ttl in 16 bits
	probeIDStride   = 64
)

func probeID(round, ttl int) uint16 { return uint16(round*probeIDStride + ttl) }

// probeRec is one probe's life: the stamps that exist, and who answered.
type probeRec struct {
	ttl              int
	tx, ktx, krx, rx int64 // user send, kernel send, kernel receive, user receive (0 = missing)
	from             net.IP
	answered, target bool
}

// rtt picks the best pair of stamps. Kernel stamps for both ends are taken as the packet leaves and arrives; mixing a kernel stamp with a
// userspace one is only done when the other kernel stamp is missing, and then the error is what it would have been anyway.
func (p *probeRec) rtt() (time.Duration, bool) {
	if !p.answered {
		return 0, false
	}
	tx, rx := p.tx, p.rx
	if p.ktx != 0 {
		tx = p.ktx
	}
	if p.krx != 0 {
		rx = p.krx
	}
	if tx == 0 || rx == 0 || rx < tx {
		return 0, false
	}
	return time.Duration(rx - tx), true
}

// traceNative probes one flow with tr and returns the hop table.
func traceNative(ctx context.Context, tr probeTransport, dst net.IP, o traceOpts) ([]Hop, error) {
	if o.cycles < 1 || o.maxTTL < 1 || o.maxTTL >= probeIDStride {
		return nil, errors.New("bad trace settings")
	}
	recs := make(map[uint16]*probeRec, o.cycles*o.maxTTL)
	reach := o.maxTTL // hops 1..reach are probed; shrinks to the destination once it answers
	var sendErr error
	handle := func(ev probeEvent) {
		r := recs[ev.id]
		if r == nil {
			return
		}
		if ev.rxNs == 0 { // a send stamp
			if ev.txNs != 0 && r.ktx == 0 {
				r.ktx = ev.txNs
			}
			return
		}
		if r.answered {
			return
		}
		r.answered, r.from, r.target = true, ev.from, ev.atTarget
		if tr.kernelStamps() {
			r.krx = ev.rxNs
		}
		r.rx = ev.rxNs
		if ev.atTarget && r.ttl < reach {
			reach = r.ttl
		}
	}
	// wait hears events until t, or until the context ends
	wait := func(t time.Time) error {
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			ev, ok, err := tr.next(minTime(t, time.Now().Add(200*time.Millisecond)))
			if err != nil {
				return err
			}
			if ok {
				handle(ev)
				continue
			}
			if !time.Now().Before(t) {
				return nil
			}
		}
	}
	nextRound := time.Now()
	for round := 0; round < o.cycles; round++ {
		for ttl := 1; ttl <= reach; ttl++ {
			id := probeID(round, ttl)
			send := tr.send
			if ds, ok := tr.(destSender); ok && round > 0 && ttl == reach {
				send = ds.sendToDest
			}
			tx, err := send(ttl, id)
			if err != nil {
				sendErr = err
				continue
			}
			recs[id] = &probeRec{ttl: ttl, tx: tx}
			if round == 0 && ttl < reach {
				// the first round does not know how far the destination is: send one hop at a time and listen between sends, so that once
				// it answers the probes stop, and it is not hit with a burst of packets for hops beyond it (rate limiters and intrusion
				// detection treat that as a flood and answer by dropping the probes that follow)
				if err := wait(time.Now().Add(firstRoundGap)); err != nil {
					return nil, err
				}
			}
		}
		nextRound = nextRound.Add(o.interval)
		if round == o.cycles-1 {
			nextRound = time.Now().Add(o.timeout)
		}
		if err := wait(nextRound); err != nil {
			return nil, err
		}
	}
	if len(recs) == 0 {
		if sendErr != nil {
			return nil, fmt.Errorf("could not send probes: %w", sendErr)
		}
		return nil, errors.New("no probes were sent")
	}
	if traceDebug() {
		for _, id := range sortedIDs(recs) {
			r := recs[uint16(id)]
			if r.ttl >= reach-1 {
				log.Printf("trace debug: dst=%s round=%d ttl=%d reach=%d answered=%v target=%v from=%v", dst, id/probeIDStride, r.ttl, reach, r.answered, r.target, r.from)
			}
		}
		for ttl := 1; ttl <= reach; ttl++ {
			sent, got := 0, map[string]int{}
			for _, r := range recs {
				if r.ttl == ttl {
					sent++
					if r.answered {
						got[r.from.String()]++
					}
				}
			}
			log.Printf("trace debug: dst=%s ttl=%d sent=%d answered_by=%v", dst, ttl, sent, got)
		}
	}
	return buildHops(recs, reach, o.cycles, dst), nil
}

func sortedIDs(recs map[uint16]*probeRec) []int {
	ids := make([]int, 0, len(recs))
	for id := range recs {
		ids = append(ids, int(id))
	}
	sort.Ints(ids)
	return ids
}

// firstRoundGap is the pause between the probes of the first round, while the distance to the destination is still unknown.
const firstRoundGap = 25 * time.Millisecond

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

// buildHops turns what was heard into the table mtr would print: hops up to the destination, or, when it never answered, up to the last
// router that did plus one silent hop.
func buildHops(recs map[uint16]*probeRec, reach, cycles int, dst net.IP) []Hop {
	byTTL := make([][]*probeRec, reach+1)
	ids := make([]int, 0, len(recs))
	for id := range recs {
		ids = append(ids, int(id))
	}
	sort.Ints(ids) // rounds in order, so "last" and the jitter run in time order
	for _, id := range ids {
		r := recs[uint16(id)]
		if r.ttl <= reach {
			byTTL[r.ttl] = append(byTTL[r.ttl], r)
		}
	}
	lastAnswer := 0
	for ttl := 1; ttl <= reach; ttl++ {
		for _, r := range byTTL[ttl] {
			if r.answered {
				lastAnswer = ttl
			}
		}
	}
	end := lastAnswer
	if end < reach {
		end++ // the first silent hop after the last answer shows where the path stops
	}
	if end == 0 {
		end = 1
	}
	hops := make([]Hop, 0, end)
	for ttl := 1; ttl <= end && ttl <= reach; ttl++ {
		hops = append(hops, hopRow(ttl, byTTL[ttl]))
	}
	return hops
}

// hopRow is one row: loss, the newest/best/worst/average round trip, standard deviation and jitter (the average and largest change
// between consecutive replies, as mtr's Javg and Jmax).
func hopRow(ttl int, rs []*probeRec) Hop {
	h := Hop{Hop: ttl, Sent: len(rs)}
	votes := map[string]int{}
	var ms []float64
	for _, r := range rs {
		if !r.answered {
			continue
		}
		votes[r.from.String()]++
		if d, ok := r.rtt(); ok {
			ms = append(ms, float64(d)/float64(time.Millisecond))
		}
	}
	answered := 0
	for _, n := range votes {
		answered += n
	}
	if h.Sent > 0 {
		h.LossPct = round2(100 * float64(h.Sent-answered) / float64(h.Sent))
	}
	best, bestN := "", 0
	for ip, n := range votes {
		if n > bestN || (n == bestN && ip < best) {
			best, bestN = ip, n
		}
	}
	if best != "" {
		h.IP = &best
	}
	if len(ms) == 0 {
		return h
	}
	var sum float64
	h.BestMs, h.WorstMs = math.Inf(1), 0
	for _, v := range ms {
		sum += v
		h.BestMs, h.WorstMs = math.Min(h.BestMs, v), math.Max(h.WorstMs, v)
	}
	h.LastMs = ms[len(ms)-1]
	h.AvgMs = sum / float64(len(ms))
	if len(ms) > 1 {
		var ss, jsum float64
		for i, v := range ms {
			ss += (v - h.AvgMs) * (v - h.AvgMs)
			if i > 0 {
				d := math.Abs(v - ms[i-1])
				jsum += d
				h.JitterMaxMs = math.Max(h.JitterMaxMs, d)
			}
		}
		h.StdevMs = math.Sqrt(ss / float64(len(ms)-1))
		h.JitterMs = jsum / float64(len(ms)-1)
	}
	return h
}

// ---- choosing the engine ----

// traceDebug turns on a line per probe and per unmatched packet from the destination in the agent's log (TRACE_DEBUG=1), to see what a
// destination really sent back when a trace looks wrong.
func traceDebug() bool { return getenv("TRACE_DEBUG", "") == "1" }

// Engines: "auto" (native where it can run, else mtr), "mtr", "native" (native only; an error says why it could not run).
func traceEngineSetting() string {
	switch v := strings.ToLower(strings.TrimSpace(getenv("TRACE_ENGINE", "auto"))); v {
	case "mtr", "native":
		return v
	}
	return "auto"
}

// nativeUnsupported says why a trace has to go to mtr, or "" when the built-in prober can take it.
func nativeUnsupported(protocol string, cycles int, target string, hostNS bool) string {
	switch {
	case hostNS:
		return "traces run in the host's network namespace (TRACE_NETNS=host)"
	case strings.EqualFold(protocol, "sctp"):
		return "the built-in prober does not send SCTP"
	case cycles > maxNativeCycles:
		return fmt.Sprintf("more than %d probes per hop", maxNativeCycles)
	}
	if reason := nativeTransportUnavailable(); reason != "" {
		return reason
	}
	if _, err := resolveIPv4(context.Background(), target); err != nil {
		return err.Error()
	}
	return ""
}

// resolveIPv4 is the target's first IPv4 address.
func resolveIPv4(ctx context.Context, target string) (net.IP, error) {
	if p := net.ParseIP(target); p != nil {
		if v4 := p.To4(); v4 != nil {
			return v4, nil
		}
		return nil, errors.New("the target is an IPv6 address; the built-in prober sends IPv4")
	}
	lctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lctx, target)
	if err != nil {
		return nil, fmt.Errorf("could not resolve %s: %w", target, err)
	}
	for _, a := range addrs {
		if v4 := a.IP.To4(); v4 != nil {
			return v4, nil
		}
	}
	return nil, errors.New("the target has no IPv4 address; the built-in prober sends IPv4")
}

// nativeTraceOpts reads the pacing settings. The default interval matches mtr's: routers answer about one probe a second at each hop, and
// the flows of a multipath trace add up on the same routers, so going faster would make healthy hops look lossy.
func nativeTraceOpts(ctx context.Context, cycles int) traceOpts {
	o := traceOpts{cycles: cycles, maxTTL: 30, interval: time.Second, timeout: 2 * time.Second}
	if ttl, ok := ctx.Value(maxTTLKey{}).(int); ok && ttl >= 1 && ttl < probeIDStride {
		o.maxTTL = ttl
	}
	if v, err := strconv.Atoi(os.Getenv("TRACE_INTERVAL_MS")); err == nil && v >= 10 && v <= 10000 {
		o.interval = time.Duration(v) * time.Millisecond
	}
	if v, err := strconv.Atoi(os.Getenv("TRACE_TIMEOUT_MS")); err == nil && v >= 100 && v <= 30000 {
		o.timeout = time.Duration(v) * time.Millisecond
	}
	return o
}

// measureFlowNative traces with the built-in prober. fallback is true when it could not start and mtr should be tried instead.
func measureFlowNative(ctx context.Context, target, protocol string, port, cycles, localPort int) (hops []Hop, fallback bool, err error) {
	dst, err := resolveIPv4(ctx, target)
	if err != nil {
		return nil, true, err
	}
	proto := strings.ToLower(protocol)
	if proto == "" {
		proto = "icmp"
	}
	switch proto {
	case "tcp":
		if port < 0 {
			port = 443 // what the agent has always probed for TCP
		} else if port == 0 {
			port = 80
		}
	case "udp":
		if port <= 0 {
			port = 33434
		}
	case "icmp":
	default:
		return nil, false, fmt.Errorf("unsupported traceroute protocol %q", proto)
	}
	tr, err := openTransport(proto, dst, port, localPort)
	if err != nil {
		return nil, true, err
	}
	defer tr.close()
	hops, err = traceNative(ctx, tr, dst, nativeTraceOpts(ctx, cycles))
	return hops, false, err
}

// measureFlowEngine tries the built-in prober unless mtr is asked for. done is false when mtr should run instead: the setting says so, or
// auto mode found the built-in prober cannot run this trace here. With TRACE_ENGINE=native a trace that cannot run is an error, not a fallback.
func measureFlowEngine(ctx context.Context, target, protocol string, port, cycles, localPort int) (hops []Hop, done bool, err error) {
	engine := traceEngineSetting()
	if engine == "mtr" {
		return nil, false, nil
	}
	if reason := nativeUnsupported(protocol, cycles, target, hostTraceWanted(realNetProbe())); reason != "" {
		if engine == "native" {
			return nil, true, fmt.Errorf("the built-in prober cannot run this trace: %s", reason)
		}
		return nil, false, nil
	}
	hops, fallback, err := measureFlowNative(ctx, target, protocol, port, cycles, localPort)
	if err != nil && fallback && engine == "auto" && ctx.Err() == nil {
		return nil, false, nil
	}
	return hops, true, err
}

// measurePathMTUNative searches with raw don't-fragment echo requests. ok is false when ping should be used instead (the setting says so, a
// trace in the host's namespace, no raw sockets).
func measurePathMTUNative(dst net.IP) (PathMTU, bool) {
	engine := traceEngineSetting()
	if engine == "mtr" || hostTraceWanted(realNetProbe()) || nativeTransportUnavailable() != "" {
		return PathMTU{}, false
	}
	probe, closeFn, err := nativeMTUProbe(dst, time.Second)
	if err != nil {
		return PathMTU{}, false
	}
	defer closeFn()
	return searchMTU(probe, mtuFloor, mtuCeiling), true
}

// nativeEngineStatus says whether traces here use the built-in prober, and if not, why ("" when they do).
func nativeEngineStatus() (usable bool, reason string) {
	switch {
	case traceEngineSetting() == "mtr":
		return false, "TRACE_ENGINE=mtr"
	case hostTraceWanted(realNetProbe()):
		return false, "traces run in the host's network namespace (TRACE_NETNS=host)"
	}
	if r := nativeTransportUnavailable(); r != "" {
		return false, r
	}
	return true, ""
}

// pingNative sends count echo requests, interval apart, and reads the replies: the same figures `ping` prints, from the same kind of
// probes, without starting a program. Standard deviation is the population one, as ping's mdev; jitter is the mean absolute difference
// between consecutive replies.
func pingNative(ctx context.Context, tr probeTransport, count int, interval, timeout time.Duration) (pingStats, error) {
	if count < 1 || count >= 1<<15 {
		return pingStats{}, errors.New("bad ping count")
	}
	recs := make(map[uint16]*probeRec, count)
	handle := func(ev probeEvent) {
		r := recs[ev.id]
		if r == nil {
			return
		}
		if ev.rxNs == 0 {
			if r.ktx == 0 {
				r.ktx = ev.txNs
			}
			return
		}
		if !ev.echo || !ev.atTarget || r.answered {
			return
		}
		r.answered, r.rx = true, ev.rxNs
		if tr.kernelStamps() {
			r.krx = ev.rxNs
		}
	}
	wait := func(t time.Time) error {
		for time.Now().Before(t) {
			if err := ctx.Err(); err != nil {
				return err
			}
			ev, ok, err := tr.next(minTime(t, time.Now().Add(200*time.Millisecond)))
			if err != nil {
				return err
			}
			if ok {
				handle(ev)
			}
		}
		return nil
	}
	var sendErr error
	next := time.Now()
	for i := 1; i <= count; i++ {
		id := uint16(i)
		tx, err := tr.send(64, id)
		if err != nil {
			sendErr = err
		} else {
			recs[id] = &probeRec{ttl: 64, tx: tx}
		}
		next = next.Add(interval)
		if i == count {
			next = time.Now().Add(timeout)
		}
		// the last wait ends early once every reply is in
		for time.Now().Before(next) {
			if err := wait(minTime(next, time.Now().Add(20*time.Millisecond))); err != nil {
				return pingStats{}, err
			}
			if i == count && allAnswered(recs, count) {
				break
			}
		}
	}
	if len(recs) == 0 {
		return pingStats{}, fmt.Errorf("could not send: %w", sendErr)
	}
	st := pingStats{Sent: count}
	var ms []float64
	for i := 1; i <= count; i++ {
		r := recs[uint16(i)]
		if r == nil || !r.answered {
			continue
		}
		if d, ok := r.rtt(); ok {
			ms = append(ms, float64(d)/float64(time.Millisecond))
		}
		st.Received++
	}
	st.LossPct = round2(100 * float64(count-st.Received) / float64(count))
	if len(ms) == 0 {
		return st, nil
	}
	var sum, sq, jsum float64
	st.MinMs = math.Inf(1)
	for i, v := range ms {
		sum += v
		sq += v * v
		st.MinMs, st.MaxMs = math.Min(st.MinMs, v), math.Max(st.MaxMs, v)
		if i > 0 {
			jsum += math.Abs(v - ms[i-1])
		}
	}
	n := float64(len(ms))
	st.AvgMs = sum / n
	st.SD = math.Sqrt(math.Max(0, sq/n-st.AvgMs*st.AvgMs))
	if len(ms) > 1 {
		st.JitterMs, st.HasJitter = jsum/(n-1), true
	}
	return st, nil
}

func allAnswered(recs map[uint16]*probeRec, count int) bool {
	for i := 1; i <= count; i++ {
		if r := recs[uint16(i)]; r == nil || !r.answered {
			return false
		}
	}
	return true
}

// pingEngine runs a ping check with the built-in prober. ok is false when the ping program should run instead.
func pingEngine(ctx context.Context, target string, count int) (st pingStats, ok bool, err error) {
	if usable, _ := nativeEngineStatus(); !usable {
		return st, false, nil
	}
	dst, err := resolveIPv4(ctx, target)
	if err != nil {
		return st, false, nil // an IPv6-only name, or one that does not resolve: ping says what is wrong
	}
	tr, err := openTransport("icmp", dst, 0, 0)
	if err != nil {
		return st, false, nil
	}
	defer tr.close()
	st, err = pingNative(ctx, tr, count, 300*time.Millisecond, 2*time.Second)
	return st, true, err
}
