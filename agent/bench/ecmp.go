//go:build linux

package main

import (
	"encoding/json"
	"flag"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// ecmp finds the branches of a load-balanced path in one pass: UDP probes keep the destination port fixed and vary only the source port, one
// flow per source port (the "Paris" approach), so each flow stays on one branch. Every flow walks the TTLs itself; they all run at once.
func cmdECMP(args []string) {
	fs := flag.NewFlagSet("ecmp", flag.ExitOnError)
	dst := fs.String("dst", "10.9.9.9", "target")
	flows := fs.Int("flows", 16, "number of flows")
	base := fs.Int("base", 40000, "first source port")
	maxTTL := fs.Int("max", 8, "max hops")
	cycles := fs.Int("c", 3, "probes per flow per hop")
	tmo := fs.Duration("t", 400*time.Millisecond, "wait for an answer")
	fs.Parse(args)

	dstA := ip4(*dst)
	icmpFD := rawICMP(false)
	rcvTimeout(icmpFD, 50*time.Millisecond)
	var mu sync.Mutex
	chans := map[uint16]chan reply{}
	for i := 0; i < *flows; i++ {
		chans[uint16(*base+i)] = make(chan reply, 8)
	}
	var stop bool
	go func() {
		buf, oob := make([]byte, 2048), make([]byte, 64)
		for {
			mu.Lock()
			s := stop
			mu.Unlock()
			if s {
				return
			}
			n, _, err := recv(icmpFD, buf, oob)
			if err != nil || n == 0 {
				continue
			}
			if r, ok := parseICMP(buf[:n]); ok && (r.typ == 11 || (r.typ == 3 && r.code == 3)) {
				if c := chans[r.sport]; c != nil {
					select {
					case c <- r:
					default:
					}
				}
			}
		}
	}()

	start := time.Now()
	paths := make([][]string, *flows)
	var wg sync.WaitGroup
	for f := 0; f < *flows; f++ {
		wg.Add(1)
		go func(f int) {
			defer wg.Done()
			sport := uint16(*base + f)
			fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
			if err != nil {
				return
			}
			defer unix.Close(fd)
			if err := unix.Bind(fd, &unix.SockaddrInet4{Port: int(sport)}); err != nil {
				return
			}
			sa := &unix.SockaddrInet4{Addr: dstA, Port: 33434}
			var path []string
			for ttl := 1; ttl <= *maxTTL; ttl++ {
				unix.SetsockoptInt(fd, unix.IPPROTO_IP, unix.IP_TTL, ttl)
				hop, done := "*", false
				for k := 0; k < *cycles && hop == "*"; k++ {
					unix.Sendto(fd, []byte("vantageprobe-probe"), 0, sa)
					select {
					case r := <-chans[sport]:
						hop = ipStr(r.from)
						done = r.typ == 3
					case <-time.After(*tmo):
					}
				}
				path = append(path, hop)
				if done {
					break
				}
			}
			paths[f] = path
		}(f)
	}
	wg.Wait()
	wall := time.Since(start)
	mu.Lock()
	stop = true
	mu.Unlock()

	distinct := map[string]int{}
	for _, p := range paths {
		distinct[strings.Join(p, ">")]++
	}
	keys := make([]string, 0)
	for k := range distinct {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var bySport []string
	for f, p := range paths {
		bySport = append(bySport, strings.Join(append([]string{itoa(*base + f)}, p...), ","))
	}
	json.NewEncoder(os.Stdout).Encode(map[string]any{"wall_ms": float64(wall) / 1e6, "flows": *flows, "distinct_paths": keys, "counts": distinct, "per_flow": bySport})
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
