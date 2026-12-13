package main

import (
	"context"
	"math"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// The route from a device to each app it tests, so an endpoint's path can be drawn hop by hop all
// the way to the app.
//
// Laptops do not carry mtr, and a user-mode program may not send raw ICMP, so the agent asks the
// operating system's own tool (tracert on Windows,
// traceroute on macOS and Linux) and reads what it prints. Those tools send a few probes per hop,
// so loss here is coarse (a share of a few probes),
// which is enough to see where a path stops answering and where the delay is added.

const (
	pathEvery       = 10 * time.Minute // how often a healthy test's route is traced
	pathEveryFailed = 2 * time.Minute  // and when the test just failed: that is the moment the route matters
	pathBudget      = 30 * time.Second
)

var (
	hopLine = regexp.MustCompile(`^\s*(\d{1,2})\s+(.*)$`)
	msToken = regexp.MustCompile(`(<?\d+(?:\.\d+)?)\s*ms`)
)

// parseSystemTrace reads the output of traceroute -n or tracert -d. One line per hop: the hop
// number, then for each probe either a time or
// an asterisk, and the address that answered (first on a Unix line, last on a Windows line). When
// several routers answer for one hop (a load
// balanced path) the first is kept.
func parseSystemTrace(out string) []Hop {
	var hops []Hop
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r", ""), "\n") {
		m := hopLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		n, _ := strconv.Atoi(m[1])
		rest := m[2]
		if strings.HasPrefix(strings.TrimSpace(rest), "to ") || strings.Contains(rest, "hops max") {
			continue
		}
		var times []float64
		for _, t := range msToken.FindAllStringSubmatch(rest, -1) {
			v := strings.TrimPrefix(t[1], "<")
			f, err := strconv.ParseFloat(v, 64)
			if err != nil {
				continue
			}
			if strings.HasPrefix(t[1], "<") {
				f = f / 2 // "<1 ms": under a millisecond
			}
			times = append(times, f)
		}
		stars := strings.Count(rest, "*")
		var ip *string
		if a := addressIn(rest); a != "" {
			ip = &a
		}
		sent := len(times) + stars
		if sent == 0 {
			continue // not a hop line (a continuation, a banner)
		}
		h := Hop{Hop: n, IP: ip, Sent: sent}
		h.LossPct = math.Round(1000*float64(stars)/float64(sent)) / 10
		if len(times) > 0 {
			sum, best, worst := 0.0, times[0], times[0]
			for _, t := range times {
				sum += t
				best, worst = math.Min(best, t), math.Max(worst, t)
			}
			h.AvgMs, h.BestMs, h.WorstMs, h.LastMs = round1(sum/float64(len(times))), best, worst, times[len(times)-1]
			if len(times) > 1 {
				var sq, jit float64
				for i, t := range times {
					sq += (t - sum/float64(len(times))) * (t - sum/float64(len(times)))
					if i > 0 {
						jit += math.Abs(t - times[i-1])
					}
				}
				h.StdevMs = round1(math.Sqrt(sq / float64(len(times))))
				h.JitterMs = round1(jit / float64(len(times)-1))
				h.JitterMaxMs = h.WorstMs - h.BestMs
			}
		}
		hops = append(hops, h)
	}
	return hops
}

// addressIn finds the first IP address on a hop line, IPv4 or IPv6 (Windows prints IPv6 in square
// brackets).
func addressIn(s string) string {
	for _, f := range strings.Fields(s) {
		f = strings.Trim(f, "[]()")
		if ip := net.ParseIP(f); ip != nil && (strings.Contains(f, ".") || strings.Count(f, ":") >= 2) {
			return f
		}
	}
	return ""
}

// systemTraceCommand is the tool and arguments for this operating system.
func systemTraceCommand(goos, host string) (string, []string) {
	if goos == "windows" {
		return "tracert", []string{"-d", "-h", "20", "-w", "1000", host}
	}
	return "traceroute", []string{"-n", "-m", "20", "-q", "2", "-w", "1", host}
}

// traceToApp traces the route to host with the operating system's tool; nil when the tool is not
// there or printed nothing usable.
func traceToApp(ctx context.Context, host string) []Hop {
	if safeArg("host", host) != nil {
		return nil
	}
	name, args := systemTraceCommand(runtime.GOOS, host)
	if b := os.Getenv("TRACEROUTE_BIN"); b != "" {
		name = b
	}
	if _, err := exec.LookPath(name); err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, pathBudget)
	defer cancel()
	out, _ := exec.CommandContext(ctx, name, args...).Output() // a partial answer after a timeout is still worth showing
	return parseSystemTrace(string(out))
}

// traceDue says whether this test's route should be traced now, and remembers it when so. Healthy
// tests are traced every pathEvery; one that
// just failed is traced sooner, because that is when the route is needed.
func (e *endpointAgent) traceDue(testID string, failed bool) bool {
	e.traceMu.Lock()
	defer e.traceMu.Unlock()
	every := pathEvery
	if failed {
		every = pathEveryFailed
	}
	if time.Since(e.lastTrace[testID]) < every {
		return false
	}
	if e.lastTrace == nil {
		e.lastTrace = map[string]time.Time{}
	}
	e.lastTrace[testID] = time.Now()
	return true
}

// traceHostFor is the host a test talks to, for the tests whose route means something (not DNS
// lookups).
func traceHostFor(t endpointTest) string {
	switch t.Type {
	case "http", "tcp", "ping", "ssl":
		h, _ := pathTarget(Check{Type: t.Type, Target: t.Target})
		return h
	}
	return ""
}
