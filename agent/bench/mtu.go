//go:build linux

package main

import (
	"encoding/json"
	"flag"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// mtu finds the largest packet that crosses the path without fragmenting. Probes are echo requests with "don't fragment" set. A router that
// says "fragmentation needed" names its limit, so one probe at the top size usually finds it and one more confirms it. When the message is
// dropped on the way (a black hole) there is only silence, and the search halves the range instead.
func cmdMTU(args []string) {
	fs := flag.NewFlagSet("mtu", flag.ExitOnError)
	dst := fs.String("dst", "10.9.9.9", "target")
	floor := fs.Int("floor", 576, "")
	ceil := fs.Int("ceil", 1500, "")
	tmo := fs.Duration("t", 1000*time.Millisecond, "wait per probe")
	fs.Parse(args)

	dstA := ip4(*dst)
	fd := rawICMP(false)
	rcvTimeout(fd, 20*time.Millisecond)
	unix.SetsockoptInt(fd, unix.IPPROTO_IP, unix.IP_MTU_DISCOVER, unix.IP_PMTUDISC_DO)
	// not connect()ed: a connected raw socket only hears from the target, and "fragmentation needed" comes from a router on the way
	sa := &unix.SockaddrInet4{Addr: dstA}
	// what the kernel already knows about this destination (a limit learned earlier is remembered for minutes) is read from a connected UDP socket
	kernelMTU := func() int {
		u, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
		if err != nil {
			return 0
		}
		defer unix.Close(u)
		if unix.Connect(u, &unix.SockaddrInet4{Addr: dstA, Port: 9}) != nil {
			return 0
		}
		m, _ := unix.GetsockoptInt(u, unix.IPPROTO_IP, unix.IP_MTU)
		return m
	}
	id := uint16(os.Getpid())
	var seq uint16
	probes := 0
	pkt := make([]byte, 2048)
	buf, oob := make([]byte, 2048), make([]byte, 64)

	type res struct {
		ok, frag bool
		mtu      int
	}
	probe := func(size int) res {
		probes++
		seq++
		p := echoPkt(pkt, id, seq, size-28)
		if err := unix.Sendto(fd, p, 0, sa); err != nil {
			if err == unix.EMSGSIZE { // the stack already learned the limit from an earlier message
				return res{frag: true, mtu: kernelMTU()}
			}
			return res{}
		}
		end := time.Now().Add(*tmo)
		for time.Now().Before(end) {
			n, _, err := recv(fd, buf, oob)
			if err != nil || n == 0 {
				continue
			}
			r, ok := parseICMP(buf[:n])
			if !ok || r.id != id || r.seq != seq {
				continue
			}
			if r.typ == 0 {
				return res{ok: true}
			}
			if r.typ == 3 && r.code == 4 {
				return res{frag: true, mtu: r.mtu}
			}
		}
		return res{}
	}

	start := time.Now()
	out := map[string]any{}
	r := probe(*ceil)
	switch {
	case r.ok:
		out["bytes"] = *ceil
	case r.frag && r.mtu >= *floor && r.mtu < *ceil:
		if v := probe(r.mtu); v.ok {
			out["bytes"], out["hint"] = r.mtu, r.mtu
		}
	}
	if out["bytes"] == nil { // no usable answer: halve the range on echo replies alone
		out["silent"] = !r.frag
		lo, hi := *floor, *ceil // lo works (assumed), hi does not
		if v := probe(lo); !v.ok {
			out["error"] = "target does not answer at the floor size"
		} else {
			for hi-lo > 1 {
				mid := (lo + hi) / 2
				if probe(mid).ok {
					lo = mid
				} else {
					hi = mid
				}
			}
			out["bytes"] = lo
		}
	}
	out["probes"], out["wall_ms"] = probes, float64(time.Since(start))/1e6
	json.NewEncoder(os.Stdout).Encode(out)
}
