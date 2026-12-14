package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Agent-to-agent network performance: voice-style UDP streams (loss, jitter, delay, estimated MOS)
// and TCP throughput,
// against a responder that any agent can run (AGENT_ECHO_LISTEN=:7070). The responder only echoes
// packets and
// sinks or sources bytes, and can require a shared key (AGENT_ECHO_KEY) so it is not an open
// reflector.

var perfMagic = [4]byte{'P', 'N', 'P', 'G'}

func keyTag(key string) [8]byte {
	h := sha256.Sum256([]byte("vantageprobe-echo:" + key))
	var t [8]byte
	copy(t[:], h[:8])
	return t
}

const (
	pktHeader  = 4 + 8 + 4 + 8 // magic, key tag, sequence, send time
	maxTCPSecs = 30
	// An extended packet adds a session id (client) and, from a responder that understands it, a
	// stamp and how many packets of that session the responder has
	// received. With it a client can tell loss on the way there from loss on the way back. Older
	// responders reflect the packet unchanged, which has no stamp.
	pktExt = pktHeader + 8 + 4 + 4
	// A responder that understands it also writes the time it received the packet (its own clock), so
	// the delay each way can be compared packet to packet. Without synchronised clocks that gives the
	// spread of the delay in each direction, never its absolute value.
	pktExt2    = pktExt + 8
	maxSession = 4096
)

var respStamp = [4]byte{'P', 'N', 'R', '2'}

// keySet is the keys a responder accepts: the one set on the agent (AGENT_ECHO_KEY), and the team
// key the control plane hands out, which is how agents of one team
// test each other without anyone copying a key. No key at all means any client may use it, as
// before.
type keySet struct {
	mu     sync.RWMutex
	tags   map[[8]byte]bool
	open   bool
	strict bool // with no keys, accept nobody (a responder that waits for the team key) instead of everybody
	anyone bool // accept every client whatever keys are set (AGENT_ECHO_OPEN)
}

func newKeySet(keys ...string) *keySet {
	k := &keySet{}
	k.set(keys...)
	return k
}

// set replaces the keys. An empty list (or only empty keys) makes the responder open.
func (k *keySet) set(keys ...string) {
	tags := map[[8]byte]bool{}
	for _, key := range keys {
		if key != "" {
			tags[keyTag(key)] = true
		}
	}
	k.mu.Lock()
	k.tags, k.open = tags, len(tags) == 0 && !k.strict
	k.mu.Unlock()
}

// adoptTeamKey takes the team key a heartbeat reply carries. A reply without one (a control plane
// that is still starting, or a lookup that
// came back empty) leaves the key the responder already has: replacing it with nothing would make
// the responder refuse every other agent
// until the next heartbeat, and the others would report a firewall that does not exist.
func adoptTeamKey(key string) {
	if key == "" {
		return
	}
	echoKeys.set(getenv("AGENT_ECHO_KEY", ""), key)
}

func (k *keySet) accepts(tag [8]byte) bool {
	k.mu.RLock()
	defer k.mu.RUnlock()
	return k.anyone || k.open || k.tags[tag]
}

// sessions counts, per client session, the packets this responder has received (for the directional
// loss estimate).
type sessions struct {
	mu sync.Mutex
	m  map[uint64]*sessionCount
}
type sessionCount struct {
	n    uint32
	last time.Time
}

func (s *sessions) bump(id uint64) uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.m == nil {
		s.m = map[uint64]*sessionCount{}
	}
	c := s.m[id]
	if c == nil {
		if len(s.m) >= maxSession { // drop the idle ones; a flood of sessions cannot grow this without bound
			for k, v := range s.m {
				if time.Since(v.last) > time.Minute {
					delete(s.m, k)
				}
			}
			if len(s.m) >= maxSession {
				return 0
			}
		}
		c = &sessionCount{}
		s.m[id] = c
	}
	c.n++
	c.last = time.Now()
	return c.n
}

// ---- responder ----

// ServeEcho runs the UDP echo and TCP throughput responder on addr until ctx ends. It returns the
// bound address.
func ServeEcho(ctx context.Context, addr, key string) (string, error) {
	return ServeEchoKeys(ctx, addr, newKeySet(key))
}

// listenBoth opens UDP and TCP on the same port. With port 0 the system picks a free UDP port, and the
// same number can already be taken for TCP by something else: then it tries another pair.
func listenBoth(addr string) (net.PacketConn, net.Listener, error) {
	host, want, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, nil, err
	}
	tries := 1
	if want == "0" {
		tries = 20
	}
	for i := 1; ; i++ {
		pc, err := net.ListenPacket("udp", addr)
		if err != nil {
			return nil, nil, err
		}
		_, port, _ := net.SplitHostPort(pc.LocalAddr().String())
		tl, err := net.Listen("tcp", net.JoinHostPort(host, port))
		if err == nil {
			return pc, tl, nil
		}
		pc.Close()
		if i >= tries {
			return nil, nil, err
		}
	}
}

// ServeEchoKeys is ServeEcho with a set of keys that can change while it runs.
func ServeEchoKeys(ctx context.Context, addr string, keys *keySet) (string, error) {
	pc, tl, err := listenBoth(addr)
	if err != nil {
		return "", err
	}
	var counts sessions
	go func() { <-ctx.Done(); pc.Close(); tl.Close() }()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if n < pktHeader || [4]byte(buf[:4]) != perfMagic || !keys.accepts([8]byte(buf[4:12])) {
				continue // not ours, or the wrong key: stay silent
			}
			if n >= pktExt { // an extended packet: say how many of this session have arrived
				if id := binary.BigEndian.Uint64(buf[pktHeader:]); id != 0 {
					copy(buf[pktHeader+8:], respStamp[:])
					binary.BigEndian.PutUint32(buf[pktHeader+12:], counts.bump(id))
					if n >= pktExt2 {
						binary.BigEndian.PutUint64(buf[pktExt:], uint64(time.Now().UnixNano()))
					}
				}
			}
			_, _ = pc.WriteTo(buf[:n], from) // same size back: no amplification
		}
	}()
	go func() {
		for {
			c, err := tl.Accept()
			if err != nil {
				return
			}
			go serveThroughput(c, keys)
		}
	}()
	return pc.LocalAddr().String(), nil
}

// Wire format of a TCP test: magic(4) keytag(8) mode(1: 'S' client sends, 'R' client receives)
// seconds(1).
func serveThroughput(c net.Conn, keys *keySet) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(2 * (maxTCPSecs + 5) * time.Second))
	hdr := make([]byte, 14)
	if _, err := io.ReadFull(c, hdr); err != nil || [4]byte(hdr[:4]) != perfMagic || !keys.accepts([8]byte(hdr[4:12])) {
		return
	}
	secs := int(hdr[13])
	if secs < 1 || secs > maxTCPSecs {
		return
	}
	switch hdr[12] {
	case 'S':
		n, _ := io.Copy(io.Discard, c) // until the client closes its side
		var out [8]byte
		binary.BigEndian.PutUint64(out[:], uint64(n))
		_, _ = c.Write(out[:])
	case 'R':
		buf := make([]byte, 64<<10)
		end := time.Now().Add(time.Duration(secs) * time.Second)
		for time.Now().Before(end) {
			if _, err := c.Write(buf); err != nil {
				return
			}
		}
	}
}

// ---- client ----

type perfStats struct {
	Sent, Received, Duplicates, OutOfOrder int
	// Replies that came back later than a de-jitter buffer would wait (playoutBuffer beyond the fastest
	// reply): a phone would throw them away, so they count against quality like lost ones.
	Discards   int
	DiscardPct float64
	LossPct    float64
	// Loss on the way there and on the way back, estimated from the responder's own count of what
	// reached it. Only when the responder understands extended packets.
	Directional            bool
	FwdLossPct, RetLossPct float64
	RTTMin, RTTAvg, RTTMax float64 // ms
	JitterMs               float64
	MOS                    float64
	RFactor                float64
	// The delay in each direction, from the responder's receive stamps. The two machines' clocks differ
	// by an unknown offset, so only how much the delay varies is real: the spread (slowest minus
	// fastest) and the jitter of each direction. Only when the responder stamps its packets.
	OneWay                   bool
	FwdSpreadMs, RetSpreadMs float64
	FwdJitterMs, RetJitterMs float64
	// Half the fastest round trip: the one-way delay if both directions are equal, which is not known.
	OneWayEstMs float64
}

// E-model (ITU-T G.107, simplified for G.711 with packet-loss concealment): estimated
// listening-quality MOS.
func emodel(oneWayMs, lossPct float64) (r, mos float64) {
	d := oneWayMs
	id := 0.024 * d
	if d > 177.3 {
		id += 0.11 * (d - 177.3)
	}
	ie := 95 * lossPct / (lossPct + 4.3)
	r = 93.2 - id - ie
	switch {
	case r < 0:
		mos = 1
	case r > 100:
		mos = 4.5
	default:
		mos = 1 + 0.035*r + 7e-6*r*(r-60)*(100-r)
	}
	return math.Round(r*10) / 10, math.Round(mos*100) / 100
}

// playoutBuffer is how much later than the fastest reply a packet may arrive and still be played.
const playoutBuffer = 60 * time.Millisecond

func voiceTest(ctx context.Context, target, key string, packets int, interval time.Duration, size int) (perfStats, error) {
	var st perfStats
	var d net.Dialer
	conn, err := d.DialContext(ctx, "udp", target)
	if err != nil {
		return st, err
	}
	defer conn.Close()
	tag := keyTag(key)
	if size < pktExt2 {
		size = pktExt2 // room for the session id, the responder's count and its receive time
	}
	var session uint64
	for session == 0 {
		var b [8]byte
		_, _ = rand.Read(b[:])
		session = binary.BigEndian.Uint64(b[:])
	}
	var maxCount uint32
	var stamped bool
	type sample struct {
		rtt      time.Duration
		seen     bool
		fwd, ret int64 // ns: receive stamp minus send time, and arrival minus receive stamp (offset included)
		stamped  bool
	}
	samples := make([]sample, packets)
	var mu sync.Mutex
	var order int64 = -1
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 2048)
		for {
			n, err := conn.Read(buf)
			if err != nil {
				return
			}
			if n < pktHeader || [4]byte(buf[:4]) != perfMagic {
				continue
			}
			seq := int(binary.BigEndian.Uint32(buf[12:]))
			sent := int64(binary.BigEndian.Uint64(buf[16:]))
			if seq < 0 || seq >= packets {
				continue
			}
			if n >= pktExt && [4]byte(buf[pktHeader+8:pktHeader+12]) == respStamp && binary.BigEndian.Uint64(buf[pktHeader:]) == session {
				if c := binary.BigEndian.Uint32(buf[pktHeader+12:]); c > 0 {
					mu.Lock()
					stamped = true
					if c > maxCount {
						maxCount = c
					}
					mu.Unlock()
				}
			}
			arrived := time.Now().UnixNano()
			rtt := time.Duration(arrived - sent)
			var fwd, ret int64
			var hasRx bool
			if n >= pktExt2 && [4]byte(buf[pktHeader+8:pktHeader+12]) == respStamp && binary.BigEndian.Uint64(buf[pktHeader:]) == session {
				if rx := int64(binary.BigEndian.Uint64(buf[pktExt:])); rx > 0 {
					fwd, ret, hasRx = rx-sent, arrived-rx, true
				}
			}
			mu.Lock()
			switch {
			case samples[seq].seen:
				st.Duplicates++
			default:
				samples[seq] = sample{rtt: rtt, seen: true, fwd: fwd, ret: ret, stamped: hasRx}
				if int64(seq) < order {
					st.OutOfOrder++
				}
				if int64(seq) > order {
					order = int64(seq)
				}
			}
			mu.Unlock()
		}
	}()
	pkt := make([]byte, size)
	copy(pkt, perfMagic[:])
	copy(pkt[4:], tag[:])
	binary.BigEndian.PutUint64(pkt[pktHeader:], session)
	tick := time.NewTicker(interval)
	defer tick.Stop()
send:
	for i := 0; i < packets; i++ {
		binary.BigEndian.PutUint32(pkt[12:], uint32(i))
		binary.BigEndian.PutUint64(pkt[16:], uint64(time.Now().UnixNano()))
		if _, err := conn.Write(pkt); err != nil {
			return st, err
		}
		st.Sent++
		select {
		case <-ctx.Done():
			break send
		case <-tick.C:
		}
	}
	select { // late packets still count if they arrive within a second
	case <-ctx.Done():
	case <-time.After(time.Second):
	}
	_ = conn.Close()
	<-done
	mu.Lock()
	defer mu.Unlock()
	var sum, prev float64
	have, first := 0, true
	minRTT := time.Duration(math.MaxInt64)
	for _, s := range samples {
		if s.seen && s.rtt < minRTT {
			minRTT = s.rtt
		}
	}
	st.RTTMin = math.MaxFloat64
	for _, s := range samples {
		if !s.seen {
			continue
		}
		have++
		if s.rtt-minRTT > playoutBuffer {
			st.Discards++
		}
		ms := float64(s.rtt) / float64(time.Millisecond)
		sum += ms
		st.RTTMin, st.RTTMax = math.Min(st.RTTMin, ms), math.Max(st.RTTMax, ms)
		if !first {
			st.JitterMs += (math.Abs(ms-prev) - st.JitterMs) / 16 // RFC 3550 interarrival jitter, from round-trip variation
		}
		first, prev = false, ms
	}
	st.Received = have
	{
		var fwdMin, fwdMax, retMin, retMax int64 = math.MaxInt64, math.MinInt64, math.MaxInt64, math.MinInt64
		var pf, pr float64
		k := 0
		for _, s := range samples {
			if !s.seen || !s.stamped {
				continue
			}
			f, r := float64(s.fwd)/1e6, float64(s.ret)/1e6
			if k > 0 {
				st.FwdJitterMs += (math.Abs(f-pf) - st.FwdJitterMs) / 16
				st.RetJitterMs += (math.Abs(r-pr) - st.RetJitterMs) / 16
			}
			pf, pr = f, r
			k++
			fwdMin, fwdMax = min(fwdMin, s.fwd), max(fwdMax, s.fwd)
			retMin, retMax = min(retMin, s.ret), max(retMax, s.ret)
		}
		if k >= 2 {
			st.OneWay = true
			st.FwdSpreadMs, st.RetSpreadMs = float64(fwdMax-fwdMin)/1e6, float64(retMax-retMin)/1e6
		}
	}
	if st.Sent > 0 {
		st.LossPct = math.Round(float64(st.Sent-have)/float64(st.Sent)*1000) / 10
	}
	if stamped && st.Sent > 0 && int(maxCount) <= st.Sent {
		k := int(maxCount) // what the responder says reached it, at the last reply that came back: a floor if the final replies were lost
		st.Directional = true
		st.FwdLossPct = math.Round(float64(st.Sent-k)/float64(st.Sent)*1000) / 10
		if k > 0 && have <= k {
			st.RetLossPct = math.Round(float64(k-have)/float64(k)*1000) / 10
		}
	}
	if have == 0 {
		st.RTTMin = 0
		return st, errors.New("no replies: the responder is unreachable, the key is wrong, or UDP is blocked")
	}
	st.RTTAvg = sum / float64(have)
	st.OneWayEstMs = st.RTTMin / 2
	st.DiscardPct = math.Round(float64(st.Discards)/float64(st.Sent)*1000) / 10
	st.RFactor, st.MOS = emodel(st.RTTAvg/2+st.JitterMs*2+20, math.Min(100, st.LossPct+st.DiscardPct)) // one-way delay plus a de-jitter buffer and codec delay
	return st, nil
}

func tcpTest(ctx context.Context, target, key string, mode byte, secs int) (mbps float64, err error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", target)
	if err != nil {
		return 0, err
	}
	defer c.Close()
	tag := keyTag(key)
	hdr := make([]byte, 14)
	copy(hdr, perfMagic[:])
	copy(hdr[4:], tag[:])
	hdr[12], hdr[13] = mode, byte(secs)
	_ = c.SetDeadline(time.Now().Add(time.Duration(secs+10) * time.Second))
	if _, err := c.Write(hdr); err != nil {
		return 0, err
	}
	start := time.Now()
	switch mode {
	case 'S':
		buf := make([]byte, 64<<10)
		end := start.Add(time.Duration(secs) * time.Second)
		for time.Now().Before(end) {
			if ctx.Err() != nil {
				return 0, ctx.Err()
			}
			if _, err := c.Write(buf); err != nil {
				return 0, fmt.Errorf("send: %w", err)
			}
		}
		_ = c.(*net.TCPConn).CloseWrite()
		var out [8]byte
		if _, err := io.ReadFull(c, out[:]); err != nil {
			return 0, errors.New("the responder did not report what it received (wrong key?)")
		}
		el := time.Since(start).Seconds()
		return float64(binary.BigEndian.Uint64(out[:])) * 8 / el / 1e6, nil
	default:
		var n atomic.Int64
		buf := make([]byte, 64<<10)
		for {
			k, err := c.Read(buf)
			n.Add(int64(k))
			if err != nil {
				break
			}
		}
		if n.Load() == 0 {
			return 0, errors.New("the responder sent nothing (wrong key, or it is not an echo responder)")
		}
		return float64(n.Load()) * 8 / time.Since(start).Seconds() / 1e6, nil
	}
}

func runPerf(ctx context.Context, c Check) runOutput {
	mode := cfgString(c.Config, "mode", "voice")
	key := cfgString(c.Config, "key", "")
	start := time.Now()
	data := map[string]any{"mode": mode}
	var problems []string
	steps := map[string]int64{}
	out := runOutput{}
	switch mode {
	case "voice", "latency":
		secs := clampInt(cfgInt(c.Config, "seconds", 5), 1, 60)
		interval, size, packets := 20*time.Millisecond, 172, secs*50 // 50 packets a second of G.711-sized payloads
		if mode == "latency" {
			interval, size, packets = 200*time.Millisecond, 64, secs*5
		}
		st, err := voiceTest(ctx, c.Target, key, packets, interval, size)
		if err != nil {
			data["sent"] = st.Sent
			return runOutput{Result: Result{Status: "failed", Error: err.Error(), DurationMs: ms(time.Since(start)), Data: mustJSON(data)}}
		}
		data["sent"], data["received"], data["loss_pct"] = st.Sent, st.Received, st.LossPct
		data["rtt_min_ms"], data["rtt_avg_ms"], data["rtt_max_ms"] = round1(st.RTTMin), round1(st.RTTAvg), round1(st.RTTMax)
		data["jitter_ms"], data["mos"], data["r_factor"] = round1(st.JitterMs), st.MOS, st.RFactor
		data["out_of_order"], data["duplicates"], data["dest_loss_pct"] = st.OutOfOrder, st.Duplicates, st.LossPct
		data["discards"], data["discard_pct"] = st.Discards, st.DiscardPct
		if st.Directional {
			data["loss_fwd_pct"], data["loss_ret_pct"] = st.FwdLossPct, st.RetLossPct
		}
		data["one_way_est_ms"] = round1(st.OneWayEstMs)
		if st.OneWay {
			data["delay_spread_fwd_ms"], data["delay_spread_ret_ms"] = round1(st.FwdSpreadMs), round1(st.RetSpreadMs)
			data["jitter_fwd_ms"], data["jitter_ret_ms"] = round1(st.FwdJitterMs), round1(st.RetJitterMs)
		}
		steps["rtt"], steps["jitter"] = int64(math.Round(st.RTTAvg)), int64(math.Round(st.JitterMs))
		if v := cfgInt(c.Config, "max_loss_pct", -1); v >= 0 && st.LossPct > float64(v) {
			problems = append(problems, fmt.Sprintf("packet loss %.1f%% (limit %d%%)", st.LossPct, v))
		}
		if v := cfgInt(c.Config, "max_discard_pct", -1); v >= 0 && st.DiscardPct > float64(v) {
			problems = append(problems, fmt.Sprintf("late packets discarded %.1f%% (limit %d%%)", st.DiscardPct, v))
		}
		if v := cfgInt(c.Config, "max_jitter_ms", 0); v > 0 && st.JitterMs > float64(v) {
			problems = append(problems, fmt.Sprintf("jitter %.1f ms (limit %d ms)", st.JitterMs, v))
		}
		if v := cfgInt(c.Config, "max_rtt_ms", 0); v > 0 && st.RTTAvg > float64(v) {
			problems = append(problems, fmt.Sprintf("round-trip time %.1f ms (limit %d ms)", st.RTTAvg, v))
		}
		if v := cfgString(c.Config, "min_mos", ""); v != "" {
			var min float64
			if _, err := fmt.Sscanf(v, "%f", &min); err == nil && st.MOS < min {
				problems = append(problems, fmt.Sprintf("estimated voice quality MOS %.2f (minimum %.1f)", st.MOS, min))
			}
		}
	case "bandwidth":
		secs := clampInt(cfgInt(c.Config, "seconds", 5), 1, maxTCPSecs)
		up, err := tcpTest(ctx, c.Target, key, 'S', secs)
		if err != nil {
			return failed(fmt.Errorf("upload test: %w", err))
		}
		steps["upload"] = int64(secs * 1000)
		down, err := tcpTest(ctx, c.Target, key, 'R', secs)
		if err != nil {
			return failed(fmt.Errorf("download test: %w", err))
		}
		steps["download"] = int64(secs * 1000)
		data["upload_mbps"], data["download_mbps"] = round1(up), round1(down)
		if v := cfgInt(c.Config, "min_upload_mbps", 0); v > 0 && up < float64(v) {
			problems = append(problems, fmt.Sprintf("upload %.1f Mbit/s (minimum %d)", up, v))
		}
		if v := cfgInt(c.Config, "min_download_mbps", 0); v > 0 && down < float64(v) {
			problems = append(problems, fmt.Sprintf("download %.1f Mbit/s (minimum %d)", down, v))
		}
	default:
		return failed(fmt.Errorf("unknown mode %q (voice, latency or bandwidth)", mode))
	}
	out.Result = Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}
	if len(problems) > 0 {
		out.Result.Status = "failed"
		out.Result.Error = joinProblems(problems)
	}
	return out
}

func round1(f float64) float64 { return math.Round(f*10) / 10 }
func joinProblems(p []string) string {
	s := ""
	for i, x := range p {
		if i > 0 {
			s += "; "
		}
		s += x
	}
	return s
}

// echoKeys are the keys the agent's own responder accepts, and echoPort the port it listens on (0
// when it does not run).
var (
	echoKeys = &keySet{strict: true}
	echoPort atomic.Int32
)

// startEcho runs the responder when AGENT_ECHO_LISTEN is set. It accepts AGENT_ECHO_KEY and the
// team key the control plane sends in its heartbeat replies, and nobody
// until it has one of them, unless AGENT_ECHO_OPEN=true.
func startEcho(ctx context.Context) {
	addr := getenv("AGENT_ECHO_LISTEN", "")
	if addr == "" {
		return
	}
	local := getenv("AGENT_ECHO_KEY", "")
	if cfgEnvBool("AGENT_ECHO_OPEN", false) {
		echoKeys.anyone = true
	}
	echoKeys.set(local)
	bound, err := ServeEchoKeys(ctx, addr, echoKeys)
	if err != nil {
		log.Printf("echo responder: %v", err)
		return
	}
	if _, port, e := net.SplitHostPort(bound); e == nil {
		if n, e := strconv.Atoi(port); e == nil {
			echoPort.Store(int32(n))
		}
	}
	switch {
	case local != "":
		log.Printf("echo responder listening on %s (UDP and TCP), key required", bound)
	case echoKeys.anyone:
		log.Printf("echo responder listening on %s (UDP and TCP), open to anyone (AGENT_ECHO_OPEN=true)", bound)
	default:
		log.Printf("echo responder listening on %s (UDP and TCP), waiting for the team key from the control plane", bound)
	}
}

// echoReport is what the heartbeat says about the responder, or nil when there is none: the port,
// and the address others should use when it is not the one the control
// plane sees this agent connect from (AGENT_ECHO_ADDRESS: a private address, or a name).
func echoReport() map[string]any {
	port := echoPort.Load()
	if port == 0 {
		return nil
	}
	r := map[string]any{"port": port}
	if a := strings.TrimSpace(getenv("AGENT_ECHO_ADDRESS", "")); a != "" {
		r["address"] = a
	}
	return r
}
