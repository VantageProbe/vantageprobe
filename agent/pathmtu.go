package main

import (
	"context"
	"fmt"
	"net"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// A link that cannot carry a full-size packet is supposed to say so ("fragmentation needed"), and
// the sender then shrinks its packets. When a
// router or firewall drops that message, large packets vanish without a word: small requests work,
// pages and uploads stall. Path MTU
// discovery measures the largest IPv4 packet that gets through unfragmented, and whether the
// refusals were announced or silent.

const (
	mtuFloor   = 576  // every IPv4 host must accept packets this size, so it is the packet that proves the target answers at all
	mtuCeiling = 1500 // Ethernet; larger paths exist but are rare and never assumed
	icmpIPv4   = 28   // IP header 20 + ICMP header 8: the payload ping sends is the packet size minus this
)

// PathMTU is what the search found.
type PathMTU struct {
	Bytes  int    `json:"bytes"`            // the largest packet that arrived without fragmenting
	Probes int    `json:"probes"`           // how many packets it took
	Silent bool   `json:"silent,omitempty"` // a larger packet was dropped with no "fragmentation needed" reply
	Hint   int    `json:"hint,omitempty"`   // the limit a router announced, when one did
	Error  string `json:"error,omitempty"`  // why it could not be measured
}

// mtuProbe is the outcome of one packet of one size.
type mtuProbe struct {
	OK   bool
	Frag bool // a router or the sender said the packet was too big (an explicit refusal, not silence)
	MTU  int  // the limit it named, when it named one
	Err  error
}

var mtuHint = regexp.MustCompile(`(?i)mtu\s*[=:]?\s*(\d{3,5})`)

// parseMTUProbe reads one ping's output and exit status into a probe outcome, for any of the ping
// implementations.
func parseMTUProbe(out string, exitErr error) mtuProbe {
	low := strings.ToLower(out)
	frag := strings.Contains(low, "message too long") || strings.Contains(low, "frag needed") || strings.Contains(low, "needs to be fragmented") || strings.Contains(low, "fragmentation needed") || strings.Contains(low, "packet too big")
	var hint int
	if m := mtuHint.FindStringSubmatch(out); m != nil {
		hint, _ = strconv.Atoi(m[1])
	}
	if frag {
		return mtuProbe{Frag: true, MTU: hint}
	}
	if exitErr == nil && (strings.Contains(low, "bytes from") || strings.Contains(low, "reply from")) && !strings.Contains(low, "unreachable") && !strings.Contains(low, "100% packet loss") && !strings.Contains(low, "100% loss") {
		return mtuProbe{OK: true}
	}
	return mtuProbe{Err: exitErr}
}

// searchMTU finds the largest size in [floor, ceiling] that probe accepts. A packet that fails
// without an announcement is tried a second time
// before it counts, so one lost packet does not look like a limit.
func searchMTU(probe func(size int) mtuProbe, floor, ceiling int) PathMTU {
	res := PathMTU{}
	call := func(size int) mtuProbe {
		res.Probes++
		p := probe(size)
		if !p.OK && !p.Frag { // silence: ask again
			res.Probes++
			p = probe(size)
		}
		if p.Frag && p.MTU >= floor && p.MTU < ceiling && res.Hint == 0 {
			res.Hint = p.MTU
		}
		return p
	}
	if base := call(floor); !base.OK {
		res.Error = fmt.Sprintf("no answer to a %d byte packet, so the path size cannot be measured (the destination may not reply to ping)", floor)
		return res
	}
	announced := false // the router that refused the largest packet named its limit
	if p := call(ceiling); p.OK {
		res.Bytes = ceiling
		return res
	} else if !p.Frag {
		res.Silent = true
	} else {
		announced = p.MTU >= floor && p.MTU < ceiling
	}
	lo, hi := floor, ceiling            // lo is known to pass, hi known to fail
	if res.Hint > lo && res.Hint < hi { // a router told us its limit: check it before searching
		if p := call(res.Hint); p.OK {
			lo = res.Hint
			if announced { // a packet of the announced size crosses the path and anything larger is what that router refused: nothing is left to search
				res.Bytes = lo
				return res
			}
		} else {
			hi = res.Hint
			if !p.Frag {
				res.Silent = true
			}
		}
	}
	for hi-lo > 1 {
		mid := (lo + hi) / 2
		p := call(mid)
		if p.OK {
			lo = mid
		} else {
			hi = mid
			if !p.Frag {
				res.Silent = true
			}
		}
	}
	res.Bytes = lo
	return res
}

// pingDF sends one echo request of the given packet size with the don't-fragment bit set.
func pingDF(ctx context.Context, ip string, size int) mtuProbe {
	payload := strconv.Itoa(size - icmpIPv4)
	var args []string
	switch runtime.GOOS {
	case "windows":
		args = []string{"-n", "1", "-w", "2000", "-f", "-l", payload, ip}
	case "darwin":
		args = []string{"-c", "1", "-t", "2", "-D", "-s", payload, ip}
	default:
		args = []string{"-n", "-c", "1", "-W", "2", "-M", "do", "-s", payload, ip}
	}
	c, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	runBin, runArgs := hostNetCmd("ping", args) // the same network as the trace
	out, err := exec.CommandContext(c, runBin, runArgs...).CombinedOutput()
	return parseMTUProbe(string(out), err)
}

// measurePathMTU resolves the target to an IPv4 address and searches for its path MTU.
func measurePathMTU(ctx context.Context, target string) PathMTU {
	host := target
	if h, _, err := net.SplitHostPort(target); err == nil {
		host = h
	}
	var ip string
	if p := net.ParseIP(host); p != nil {
		if p.To4() != nil {
			ip = p.String()
		}
	} else if addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host); err == nil {
		for _, a := range addrs {
			if a.IP.To4() != nil {
				ip = a.IP.String()
				break
			}
		}
	}
	if ip == "" {
		return PathMTU{Error: "path size is measured over IPv4 and the target has no IPv4 address"}
	}
	if res, ok := measurePathMTUNative(net.ParseIP(ip)); ok {
		return res
	}
	if _, err := exec.LookPath("ping"); err != nil {
		return PathMTU{Error: "ping is not installed on this agent"}
	}
	return searchMTU(func(size int) mtuProbe { return pingDF(ctx, ip, size) }, mtuFloor, mtuCeiling)
}
