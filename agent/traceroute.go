package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// Hop is one row of the path table the control plane stores and enriches (ASN, owner, reverse DNS).
type Hop struct {
	Hop     int     `json:"hop"`
	IP      *string `json:"ip"` // nil = no reply
	LossPct float64 `json:"loss_pct"`
	Sent    int     `json:"sent"`
	LastMs  float64 `json:"last_ms"`
	AvgMs   float64 `json:"avg_ms"`
	BestMs  float64 `json:"best_ms"`
	WorstMs float64 `json:"worst_ms"`
	StdevMs float64 `json:"stdev_ms"`
	// JitterMs is the average change between consecutive replies from this hop (mtr's Javg),
	// JitterMaxMs the largest.
	JitterMs    float64 `json:"jitter_ms"`
	JitterMaxMs float64 `json:"jitter_max_ms"`
	// Alts lists every router that answered at this hop number when several flows were probed and
	// they did not all take the same path.
	Alts []HopAlt `json:"alts,omitempty"`
	// RDNS is the reverse name of a private address, looked up from this machine (hoprdns.go); public ones are named by the control plane.
	RDNS string `json:"rdns,omitempty"`
}

type mtrReport struct {
	Report struct {
		Hubs []struct {
			Count int     `json:"count"`
			Host  string  `json:"host"`
			Loss  float64 `json:"Loss%"`
			Snt   int     `json:"Snt"`
			Last  float64 `json:"Last"`
			Avg   float64 `json:"Avg"`
			Best  float64 `json:"Best"`
			Wrst  float64 `json:"Wrst"`
			StDev float64 `json:"StDev"`
			Javg  float64 `json:"Javg"`
			Jmax  float64 `json:"Jmax"`
		} `json:"hubs"`
	} `json:"report"`
}

// parseMTR turns `mtr -j` output into hops. Hops that never answered ("???") have a nil IP.
func parseMTR(raw []byte) ([]Hop, error) {
	var r mtrReport
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, fmt.Errorf("could not read mtr output: %w", err)
	}
	if len(r.Report.Hubs) == 0 {
		return nil, fmt.Errorf("mtr returned no hops")
	}
	hops := make([]Hop, 0, len(r.Report.Hubs))
	for _, h := range r.Report.Hubs {
		hop := Hop{Hop: h.Count, LossPct: h.Loss, Sent: h.Snt, LastMs: h.Last, AvgMs: h.Avg, BestMs: h.Best, WorstMs: h.Wrst, StdevMs: h.StDev, JitterMs: h.Javg, JitterMaxMs: h.Jmax}
		if host := strings.TrimSpace(h.Host); host != "" && host != "???" {
			hop.IP = &host
		}
		hops = append(hops, hop)
	}
	return hops, nil
}

// runTraceroute runs mtr and sends the raw hops. The control plane decides pass or fail (it knows
// the loss
// threshold and ignores ICMP rate limiting on routers in the middle), so the agent reports "passed"
// when
// it could measure a path at all.
func runTraceroute(ctx context.Context, c Check) runOutput {
	cycles := cfgInt(c.Config, "cycles", 10)
	if cycles < 3 || cycles > 100 {
		cycles = 10
	}
	start := time.Now()
	protocol := cfgString(c.Config, "protocol", "icmp")
	flows := cfgInt(c.Config, "flows", defaultFlows(protocol))
	if flows < 1 || flows > maxFlows {
		flows = 1
	}
	if flows > 1 && !flowsVary(protocol) {
		return failed(fmt.Errorf("probing several flows needs the tcp or udp protocol (icmp probes all take the same path)"))
	}
	if ttl := cfgInt(c.Config, "max_ttl", 0); ttl > 0 {
		ctx = withMaxTTL(ctx, ttl)
	}
	hops, mp, err := measureFlows(ctx, c.Target, protocol, cfgInt(c.Config, "port", -1), cycles, flows)
	if err != nil {
		return failed(err)
	}
	if cfgBool(c.Config, "rdns", true) {
		nameHops(ctx, hops)
	}
	data := map[string]any{"hops": hops, "protocol": protocol, "cycles": cycles}
	if ip := resolvedIP(ctx, c.Target, hops); ip != "" {
		data["resolved_ip"] = ip // what the target name resolved to, shown with the result
	}
	if mp != nil {
		data["multipath"] = mp
	}
	if note := rootlessLimit(realNetProbe()); note != "" {
		data["path_note"] = note // so a path that looks broken says what is known against it
	}
	if cfgBool(c.Config, "mtu", false) {
		mctx, cancel := context.WithTimeout(ctx, 90*time.Second)
		data["mtu"] = measurePathMTU(mctx, c.Target)
		cancel()
	}
	if j := destinationJitter(hops); j != nil {
		data["jitter_ms"] = *j // so a jitter alert rule can watch the path to the destination
	}
	return runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Data: mustJSON(data)}}
}

type maxTTLKey struct{}

// withMaxTTL limits how many hops a trace goes through (mtr's -m); the default is 30.
func withMaxTTL(ctx context.Context, n int) context.Context {
	return context.WithValue(ctx, maxTTLKey{}, n)
}

// resolvedIP is the address the target name resolves to: the destination hop when the trace reached it, else a lookup, so a trace that
// stopped short still says where it was going.
func resolvedIP(ctx context.Context, target string, hops []Hop) string {
	if net.ParseIP(target) != nil {
		return target
	}
	if n := len(hops); n > 0 && hops[n-1].IP != nil && hops[n-1].LossPct < 100 {
		return *hops[n-1].IP
	}
	lctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(lctx, target)
	if err != nil || len(ips) == 0 {
		return ""
	}
	return ips[0].IP.String()
}

// destinationJitter is the jitter of the last hop that answered, which is the destination when the
// path completes.
func destinationJitter(hops []Hop) *float64 {
	for i := len(hops) - 1; i >= 0; i-- {
		if hops[i].IP != nil && hops[i].Sent > 0 {
			j := hops[i].JitterMs
			return &j
		}
	}
	return nil
}

// measurePath runs mtr to a target and returns the hops. port -1 means "the protocol's default".
func measurePath(ctx context.Context, target, protocol string, port, cycles int) ([]Hop, error) {
	return measureFlow(ctx, target, protocol, port, cycles, 0)
}

// measureFlow is measurePath from a fixed local (source) port. Routers that split traffic over
// several links decide by hashing the
// addresses and ports of a packet, so each source port is one flow and follows one path. localPort
// 0 lets mtr choose.
func measureFlow(ctx context.Context, target, protocol string, port, cycles, localPort int) ([]Hop, error) {
	if err := safeArg("target", target); err != nil {
		return nil, err
	}
	if hops, done, err := measureFlowEngine(ctx, target, protocol, port, cycles, localPort); done {
		return hops, err
	}
	bin := getenv("MTR_BIN", "mtr")
	// -o picks the columns: loss, sent, newest, best, average, worst, standard deviation, and the
	// three jitter figures
	args := []string{"-n", "-j", "-c", strconv.Itoa(cycles), "-o", "LSNBAWVJMXI"}
	switch p := strings.ToLower(protocol); p {
	case "tcp":
		args = append(args, "-T")
		if port < 0 {
			port = 443
		}
		if port > 0 {
			args = append(args, "-P", strconv.Itoa(port))
		}
	case "udp":
		args = append(args, "-u")
		if port > 0 {
			args = append(args, "-P", strconv.Itoa(port))
		}
	case "sctp":
		args = append(args, "--sctp")
		if port > 0 {
			args = append(args, "-P", strconv.Itoa(port))
		}
	case "icmp", "":
	default:
		return nil, fmt.Errorf("unsupported traceroute protocol %q", p)
	}
	if ttl, ok := ctx.Value(maxTTLKey{}).(int); ok && ttl >= 1 && ttl <= 64 {
		args = append(args, "-m", strconv.Itoa(ttl))
	}
	if localPort > 0 {
		args = append(args, "-L", strconv.Itoa(localPort))
	}
	args = append(args, target)

	var stderr strings.Builder
	runBin, runArgs := hostNetCmd(bin, args) // in the host's network namespace when asked to (TRACE_NETNS=host)
	cmd := exec.CommandContext(ctx, runBin, runArgs...)
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if _, lookErr := exec.LookPath(bin); lookErr != nil {
			return nil, fmt.Errorf("%s is not installed on this agent", bin)
		}
		if hint := nsenterHint(stderr.String()); hint != "" {
			return nil, errors.New(hint)
		}
		if msg := lastLine(stderr.String()); msg != "" {
			return nil, fmt.Errorf("mtr failed: %s", strings.TrimPrefix(msg, "mtr: "))
		}
		return nil, err
	}
	// mtr exits 0 with nothing on stdout when it cannot resolve the target, so report what it
	// printed instead.
	if len(strings.TrimSpace(string(out))) == 0 {
		if msg := lastLine(stderr.String()); msg != "" {
			return nil, fmt.Errorf("mtr failed: %s", strings.TrimPrefix(msg, "mtr: "))
		}
		return nil, fmt.Errorf("mtr returned no output")
	}
	return parseMTR(out)
}

// lastLine returns the last non-empty line of s, trimmed (where ping and mtr put their error
// message).
func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	return strings.TrimSpace(lines[len(lines)-1])
}
