//go:build linux

package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"flag"
	"math"
	"net"
	"os"
	"runtime"
	"runtime/metrics"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type rec struct {
	ID  uint16 `json:"id"`
	Seq uint16 `json:"seq"`
	TTL int    `json:"ttl"`
	Hop string `json:"hop"`
	TX  int64  `json:"tx"`  // userspace send time, ns
	URX int64  `json:"urx"` // userspace receive time, ns
	KRX int64  `json:"krx"` // kernel receive time, ns (syscall mode only)
	KTX int64  `json:"ktx"` // kernel send time, ns (syscall mode only)
}

type hub struct {
	Count int     `json:"count"`
	Host  string  `json:"host"`
	Loss  float64 `json:"Loss%"`
	Snt   int     `json:"Snt"`
	Last  float64 `json:"Last"`
	Avg   float64 `json:"Avg"`
	Best  float64 `json:"Best"`
	Wrst  float64 `json:"Wrst"`
	StDev float64 `json:"StDev"`
}

// ---- background pressure that stands in for the rest of a busy agent ----

type node struct {
	next *node
	pad  [48]byte
}

var sink *node

func startChurn(liveMB, rateMB int) {
	if liveMB <= 0 && rateMB <= 0 {
		return
	}
	// a live heap full of pointers, so every collection has real marking to do
	n := liveMB * 1024 * 1024 / 64
	var head *node
	for i := 0; i < n; i++ {
		head = &node{next: head}
	}
	sink = head
	if rateMB <= 0 {
		return
	}
	for g := 0; g < 2; g++ {
		go func() {
			per := rateMB * 1024 * 1024 / 64 / 2 / 100 // objects per 10 ms slice, per goroutine
			for {
				var l *node
				for i := 0; i < per; i++ {
					l = &node{next: l}
				}
				_ = l
				time.Sleep(10 * time.Millisecond)
			}
		}()
	}
}

type gcStat struct {
	GCs      uint32  `json:"gcs"`
	PauseP99 float64 `json:"gc_pause_p99_us"`
	PauseMax float64 `json:"gc_pause_max_us"`
	SchedP99 float64 `json:"sched_wait_p99_us"`
	SchedMax float64 `json:"sched_wait_max_us"`
	HeapMB   float64 `json:"heap_mb"`
	CPUms    float64 `json:"cpu_ms"`
	AllocKB  float64 `json:"alloc_kb"`
	Mallocs  float64 `json:"mallocs"`
	WallMs   float64 `json:"wall_ms"`
}

func hist(name string) *metrics.Float64Histogram {
	s := []metrics.Sample{{Name: name}}
	metrics.Read(s)
	if s[0].Value.Kind() != metrics.KindFloat64Histogram {
		return nil
	}
	h := s[0].Value.Float64Histogram()
	return &metrics.Float64Histogram{Counts: append([]uint64(nil), h.Counts...), Buckets: h.Buckets}
}

// histDelta gives the p99 and max (in microseconds) of what was recorded between two readings.
func histDelta(a, b *metrics.Float64Histogram) (p99, max float64) {
	if a == nil || b == nil {
		return math.NaN(), math.NaN()
	}
	d := make([]uint64, len(b.Counts))
	var tot uint64
	for i := range d {
		d[i] = b.Counts[i] - a.Counts[i]
		tot += d[i]
	}
	if tot == 0 {
		return 0, 0
	}
	up := func(i int) float64 {
		v := b.Buckets[i+1]
		if math.IsInf(v, 1) {
			v = b.Buckets[i]
		}
		return v * 1e6
	}
	var cum uint64
	p99 = -1
	for i, c := range d {
		if c == 0 {
			continue
		}
		cum += c
		max = up(i)
		if p99 < 0 && float64(cum) >= 0.99*float64(tot) {
			p99 = up(i)
		}
	}
	return p99, max
}

type snap struct {
	pause, sched *metrics.Float64Histogram
	ms           runtime.MemStats
	cpu          time.Duration
	at           time.Time
}

func take() snap {
	var s snap
	runtime.ReadMemStats(&s.ms)
	s.pause, s.sched = hist("/gc/pauses:seconds"), hist("/sched/latencies:seconds")
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	s.cpu = time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
	s.at = time.Now()
	return s
}

func (a snap) to(b snap) gcStat {
	var g gcStat
	g.GCs = b.ms.NumGC - a.ms.NumGC
	g.PauseP99, g.PauseMax = histDelta(a.pause, b.pause)
	g.SchedP99, g.SchedMax = histDelta(a.sched, b.sched)
	g.HeapMB = float64(b.ms.HeapAlloc) / 1e6
	g.CPUms = float64(b.cpu-a.cpu) / 1e6
	g.AllocKB = float64(b.ms.TotalAlloc-a.ms.TotalAlloc) / 1024
	g.Mallocs = float64(b.ms.Mallocs - a.ms.Mallocs)
	g.WallMs = float64(b.at.Sub(a.at)) / 1e6
	return g
}

// ---- the trace ----

func cmdTrace(args []string) {
	fs := flag.NewFlagSet("trace", flag.ExitOnError)
	dst := fs.String("dst", "10.9.9.9", "target")
	cycles := fs.Int("c", 10, "probes per hop")
	itv := fs.Float64("i", 0.2, "seconds between rounds")
	maxTTL := fs.Int("max", 12, "max hops")
	io := fs.String("io", "syscall", "syscall (blocking recvmsg, kernel timestamps) | poller (Go net poller)")
	dump := fs.String("dump", "", "write every probe here (jsonl)")
	live := fs.Int("churn-live", 0, "MB of live pointer-heavy heap kept by the process")
	rate := fs.Int("churn-rate", 0, "MB/s of garbage allocated by the process")
	gcoff := fs.Bool("gcoff", false, "GC off (reference)")
	fs.Parse(args)
	if *gcoff {
		debugGCOff()
	}
	startChurn(*live, *rate)
	runtime.GC()

	dstA := ip4(*dst)
	id := uint16(os.Getpid())
	n := *cycles*32 + 64
	txs := make([]int64, n)
	recs := make([]rec, 0, n)
	var mu sync.Mutex
	txK := make([]int64, n)
	sidSeq := make([]uint16, n)
	var sends uint32
	var stop atomic.Bool
	var wg sync.WaitGroup

	var sendTTL func(ttl int, p []byte)
	switch *io {
	case "poller":
		pc, err := net.ListenPacket("ip4:icmp", "0.0.0.0")
		if err != nil {
			die("%v", err)
		}
		ipc := pc.(*net.IPConn)
		sc, _ := ipc.SyscallConn()
		to := &net.IPAddr{IP: net.IP(dstA[:])}
		sendTTL = func(ttl int, p []byte) {
			sc.Control(func(fd uintptr) { unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_TTL, ttl) })
			ipc.WriteToIP(p, to)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, 2048)
			for !stop.Load() {
				ipc.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
				k, a, err := ipc.ReadFromIP(buf)
				u := time.Now().UnixNano()
				if err != nil || k == 0 {
					continue
				}
				var from [4]byte
				copy(from[:], a.IP.To4())
				if r, ok := icmpBody(buf[:k], from); ok && r.id == id {
					mu.Lock()
					recs = append(recs, rec{ID: id, Seq: r.seq, TTL: int(r.seq & 31), Hop: ipStr(r.from), URX: u})
					mu.Unlock()
				}
			}
		}()
	default:
		fd := rawICMP(true)
		rcvTimeout(fd, 50*time.Millisecond)
		sa := &unix.SockaddrInet4{Addr: dstA}
		sendTTL = func(ttl int, p []byte) {
			unix.SetsockoptInt(fd, unix.IPPROTO_IP, unix.IP_TTL, ttl)
			sidSeq[sends] = binary.BigEndian.Uint16(p[6:])
			sends++
			unix.Sendto(fd, p, 0, sa)
		}
		put := func(id uint32, ts int64) {
			if int(id) < len(sidSeq) {
				atomic.StoreInt64(&txK[sidSeq[id]], ts)
			}
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf, oob := make([]byte, 2048), make([]byte, 128)
			for !stop.Load() {
				k, kts, err := recv(fd, buf, oob)
				u := time.Now().UnixNano()
				drainTx(fd, oob, put)
				if err != nil || k == 0 {
					continue
				}
				if r, ok := parseICMP(buf[:k]); ok && r.id == id {
					mu.Lock()
					recs = append(recs, rec{ID: id, Seq: r.seq, TTL: int(r.seq & 31), Hop: ipStr(r.from), URX: u, KRX: kts})
					mu.Unlock()
				}
			}
		}()
	}

	before := take()
	pkt := make([]byte, 128)
	next := time.Now()
	H := *maxTTL
	for c := 0; c < *cycles; c++ {
		for ttl := 1; ttl <= H; ttl++ {
			seq := uint16(c*32 + ttl)
			p := echoPkt(pkt, id, seq, 56)
			atomic.StoreInt64(&txs[seq], time.Now().UnixNano())
			sendTTL(ttl, p)
		}
		next = next.Add(time.Duration(*itv * float64(time.Second)))
		time.Sleep(time.Until(next))
		if c == 0 { // the first round found how far away the target is, as mtr does
			mu.Lock()
			for _, r := range recs {
				if r.Hop == *dst && r.TTL < H {
					H = r.TTL
				}
			}
			mu.Unlock()
		}
	}
	time.Sleep(1200 * time.Millisecond)
	after := take()
	stop.Store(true)
	wg.Wait()

	// fill in send times and aggregate per hop
	type agg struct {
		hosts map[string]int
		rtt   []float64
		last  float64
	}
	hops := map[int]*agg{}
	sort.Slice(recs, func(i, j int) bool { return recs[i].Seq < recs[j].Seq })
	var out *bufio.Writer
	if *dump != "" {
		f, _ := os.Create(*dump)
		defer f.Close()
		out = bufio.NewWriter(f)
		defer out.Flush()
	}
	for i := range recs {
		r := &recs[i]
		r.TX = atomic.LoadInt64(&txs[r.Seq])
		r.KTX = atomic.LoadInt64(&txK[r.Seq])
		if r.TX == 0 {
			continue
		}
		a := hops[r.TTL]
		if a == nil {
			a = &agg{hosts: map[string]int{}}
			hops[r.TTL] = a
		}
		a.hosts[r.Hop]++
		ms := float64(r.URX-r.TX) / 1e6
		if r.KRX != 0 && r.KTX != 0 { // the kernel's own stamps for both ends
			ms = float64(r.KRX-r.KTX) / 1e6
		}
		a.rtt = append(a.rtt, ms)
		a.last = ms
		if out != nil {
			b, _ := json.Marshal(r)
			out.Write(b)
			out.WriteByte('\n')
		}
	}
	var hubs []hub
	for ttl := 1; ttl <= H; ttl++ {
		a := hops[ttl]
		h := hub{Count: ttl, Snt: *cycles, Host: "???", Loss: 100}
		if a != nil {
			best := ""
			for k, v := range a.hosts {
				if best == "" || v > a.hosts[best] {
					best = k
				}
			}
			h.Host, h.Loss = best, 100*float64(*cycles-len(a.rtt))/float64(*cycles)
			h.Last, h.Avg, h.Best, h.Wrst, h.StDev = a.last, mean(a.rtt), minOf(a.rtt), maxOf(a.rtt), stdev(a.rtt)
		}
		hubs = append(hubs, h)
	}
	g := before.to(after)
	json.NewEncoder(os.Stdout).Encode(map[string]any{"io": *io, "hubs": hubs, "gc": g})
}
