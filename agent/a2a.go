package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Agent to agent: one agent measures the network path to each of its peers, which run the echo
// responder. The control plane hands every agent its list of peers (their
// addresses and the team key) when it leases the check, so nothing is typed by hand. A path that
// does not answer is explained, because the usual reason is a firewall:
// the agent tries TCP to the same port, which tells a closed port (nothing listening) from a
// filtered one (dropped on the way) from UDP being blocked alone.

// A2APeer is one agent to test.
type A2APeer struct {
	ID, Name, Host string
	Port           int
	Key            string
}

// Why a path did not answer.
const (
	classOK         = ""
	classRefused    = "refused"     // the machine answered the TCP connection with a reset: it is reachable, nothing listens on that port
	classFiltered   = "filtered"    // neither UDP nor TCP got an answer: a firewall is dropping them, or the address is not reachable from here
	classUDPBlocked = "udp-blocked" // TCP connects, UDP gets no reply: UDP is blocked on the way, or the responder was started with a different key
)

// PeerResult is what one path looked like.
type PeerResult struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Host      string  `json:"host"`
	Port      int     `json:"port"`
	Status    string  `json:"status"` // ok, bad (it answers but is over a limit), unreachable
	Class     string  `json:"class,omitempty"`
	Error     string  `json:"error,omitempty"`
	Sent      int     `json:"sent"`
	Received  int     `json:"received"`
	LossPct   float64 `json:"loss_pct"`
	FwdLoss   float64 `json:"loss_fwd_pct"`
	RetLoss   float64 `json:"loss_ret_pct"`
	Direction bool    `json:"directional"`
	RTTMin    float64 `json:"rtt_min_ms"`
	RTTAvg    float64 `json:"rtt_avg_ms"`
	RTTMax    float64 `json:"rtt_max_ms"`
	JitterMs  float64 `json:"jitter_ms"`
	MOS       float64 `json:"mos"`
	UpMbps    float64 `json:"upload_mbps,omitempty"`
	DownMbps  float64 `json:"download_mbps,omitempty"`
	// Half the fastest round trip (equal directions assumed), and, when the other agent stamps its
	// packets, how much the delay varies each way (spread = slowest minus fastest, clock offset cancels).
	OneWayEst   float64 `json:"one_way_est_ms,omitempty"`
	SpreadFwd   float64 `json:"delay_spread_fwd_ms,omitempty"`
	SpreadRet   float64 `json:"delay_spread_ret_ms,omitempty"`
	JitterFwd   float64 `json:"jitter_fwd_ms,omitempty"`
	JitterRet   float64 `json:"jitter_ret_ms,omitempty"`
	DelayPerDir bool    `json:"delay_per_direction,omitempty"`
}

func peersFrom(cfg map[string]any) []A2APeer {
	raw, _ := cfg["peers"].([]any)
	var out []A2APeer
	for _, r := range raw {
		m, _ := r.(map[string]any)
		host := cfgString(m, "host", "")
		port := cfgInt(m, "port", 0)
		if host == "" || port <= 0 || port > 65535 {
			continue
		}
		out = append(out, A2APeer{ID: cfgString(m, "id", ""), Name: cfgString(m, "name", host), Host: host, Port: port, Key: cfgString(m, "key", "")})
	}
	return out
}

// dialTCP is how classify tries the port; a test replaces it to produce the errors a firewall
// causes.
var dialTCP = func(ctx context.Context, addr string) (net.Conn, error) {
	d := net.Dialer{Timeout: 3 * time.Second}
	return d.DialContext(ctx, "tcp", addr)
}

// classify says why a path got no UDP reply, by trying TCP to the same port.
func classify(ctx context.Context, host string, port int) (class, why string) {
	c, err := dialTCP(ctx, net.JoinHostPort(host, strconv.Itoa(port)))
	if err == nil {
		c.Close()
		return classUDPBlocked, fmt.Sprintf("TCP port %d connects but UDP gets no reply: UDP is blocked on the way, or the responder there uses a different key", port)
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return classRefused, fmt.Sprintf("the machine answers but nothing is listening on port %d: the echo responder is not running there (AGENT_ECHO_LISTEN)", port)
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return classFiltered, fmt.Sprintf("no answer on UDP or TCP port %d: a firewall is dropping it, or the address is not reachable from here", port)
	}
	return classFiltered, fmt.Sprintf("cannot reach %s: %s", host, shortErr(err))
}

// probePeer measures one path.
func probePeer(ctx context.Context, p A2APeer, cfg map[string]any) PeerResult {
	r := PeerResult{ID: p.ID, Name: p.Name, Host: p.Host, Port: p.Port}
	target := net.JoinHostPort(p.Host, strconv.Itoa(p.Port))
	packets := clampInt(cfgInt(cfg, "packets", 50), 10, 500)
	interval := time.Duration(clampInt(cfgInt(cfg, "interval_ms", 20), 5, 1000)) * time.Millisecond
	st, err := voiceTest(ctx, target, p.Key, packets, interval, 172)
	r.Sent, r.Received = st.Sent, st.Received
	if err != nil {
		if ctx.Err() != nil {
			r.Status, r.Error = "unreachable", "stopped before it finished"
			return r
		}
		r.Status = "unreachable"
		r.Class, r.Error = classify(ctx, p.Host, p.Port)
		r.LossPct = 100
		return r
	}
	r.LossPct, r.FwdLoss, r.RetLoss, r.Direction = st.LossPct, st.FwdLossPct, st.RetLossPct, st.Directional
	r.RTTMin, r.RTTAvg, r.RTTMax = round1(st.RTTMin), round1(st.RTTAvg), round1(st.RTTMax)
	r.JitterMs, r.MOS = round1(st.JitterMs), st.MOS
	r.OneWayEst = round1(st.OneWayEstMs)
	if st.OneWay {
		r.DelayPerDir = true
		r.SpreadFwd, r.SpreadRet = round1(st.FwdSpreadMs), round1(st.RetSpreadMs)
		r.JitterFwd, r.JitterRet = round1(st.FwdJitterMs), round1(st.RetJitterMs)
	}
	r.Status = "ok"
	var over []string
	limit := func(key string, def int) float64 { return float64(cfgInt(cfg, key, def)) }
	if v := limit("max_loss_pct", 5); st.LossPct > v {
		where := ""
		if st.Directional && math.Max(st.FwdLossPct, st.RetLossPct) > 0 {
			if st.FwdLossPct >= st.RetLossPct {
				where = fmt.Sprintf(", mostly on the way there (%.0f%% there, %.0f%% back)", st.FwdLossPct, st.RetLossPct)
			} else {
				where = fmt.Sprintf(", mostly on the way back (%.0f%% there, %.0f%% back)", st.FwdLossPct, st.RetLossPct)
			}
		}
		over = append(over, fmt.Sprintf("packet loss %.1f%% (limit %.0f%%)%s", st.LossPct, v, where))
	}
	if v := limit("max_rtt_ms", 0); v > 0 && st.RTTAvg > v {
		over = append(over, fmt.Sprintf("round-trip time %.1f ms (limit %.0f ms)", st.RTTAvg, v))
	}
	if v := limit("max_jitter_ms", 0); v > 0 && st.JitterMs > v {
		over = append(over, fmt.Sprintf("jitter %.1f ms (limit %.0f ms)", st.JitterMs, v))
	}
	if cfgBool(cfg, "throughput", false) {
		secs := clampInt(cfgInt(cfg, "seconds", 3), 1, 10)
		if up, err := tcpTest(ctx, target, p.Key, 'S', secs); err == nil {
			r.UpMbps = round1(up)
		}
		if down, err := tcpTest(ctx, target, p.Key, 'R', secs); err == nil {
			r.DownMbps = round1(down)
		}
		if v := limit("min_mbps", 0); v > 0 && ((r.UpMbps > 0 && r.UpMbps < v) || (r.DownMbps > 0 && r.DownMbps < v)) {
			over = append(over, fmt.Sprintf("throughput %.1f up, %.1f down Mbit/s (minimum %.0f)", r.UpMbps, r.DownMbps, v))
		}
	}
	if len(over) > 0 {
		r.Status, r.Error = "bad", strings.Join(over, "; ")
	}
	return r
}

// runA2A tests every peer the control plane listed, a few at a time.
func runA2A(ctx context.Context, c Check) runOutput {
	start := time.Now()
	peers := peersFrom(c.Config)
	if len(peers) == 0 {
		return failed(errors.New("there are no other agents to test: the others must run the echo responder (AGENT_ECHO_LISTEN=:7070) and be in this check's scope"))
	}
	results := make([]PeerResult, len(peers))
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, p := range peers {
		wg.Add(1)
		go func(i int, p A2APeer) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[i] = probePeer(ctx, p, c.Config)
		}(i, p)
	}
	wg.Wait()
	sort.SliceStable(results, func(a, b int) bool { return results[a].Name < results[b].Name })
	var bad []string
	var worst float64
	rtt := 0.0
	ok := 0
	for _, r := range results {
		worst = math.Max(worst, r.LossPct)
		switch r.Status {
		case "ok":
			ok++
			rtt += r.RTTAvg
		default:
			why := r.Error
			if r.Class != classOK {
				why = r.Class
			}
			bad = append(bad, fmt.Sprintf("%s (%s)", r.Name, firstClause(why)))
		}
	}
	data := map[string]any{"peers": results, "worst_loss_pct": worst, "dest_loss_pct": worst, "ok_peers": ok, "failed_peers": len(bad)}
	steps := map[string]int64{}
	if ok > 0 {
		steps["rtt"] = int64(math.Round(rtt / float64(ok)))
	}
	out := runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	if len(bad) > 0 {
		out.Result.Status = "failed"
		out.Result.Error = fmt.Sprintf("%d of %d paths failing: %s", len(bad), len(results), strings.Join(bad, ", "))
	}
	return out
}

func firstClause(s string) string {
	if i := strings.IndexAny(s, ";:"); i > 0 {
		return s[:i]
	}
	return s
}
