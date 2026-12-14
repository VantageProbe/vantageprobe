//go:build linux

package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"sort"
	"syscall"
	"time"
)

func readJSONL[T any](path string) []T {
	f, err := os.Open(path)
	if err != nil {
		die("%v", err)
	}
	defer f.Close()
	var out []T
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		var v T
		if json.Unmarshal(sc.Bytes(), &v) == nil {
			out = append(out, v)
		}
	}
	return out
}

func row(name string, v []float64) {
	fmt.Printf("  %-34s n=%-5d min %8.1f  p50 %8.1f  p90 %8.1f  p99 %8.1f  max %9.1f\n", name, len(v), minOf(v), pct(v, .5), pct(v, .9), pct(v, .99), maxOf(v))
}

// compare sets what a prober reported against the wire. The truth file is the kernel's own timestamps of the packets on the interface.
func cmdCompare(args []string) {
	fs := flag.NewFlagSet("compare", flag.ExitOnError)
	truth := fs.String("truth", "", "capture output")
	dump := fs.String("dump", "", "native prober per-probe output")
	mtr := fs.String("mtr", "", "mtr -j output")
	fs.Parse(args)
	tr := map[uint32]wire{}
	for _, w := range readJSONL[wire](*truth) {
		tr[uint32(w.ID)<<16|uint32(w.Seq)] = w
	}
	if *dump != "" {
		var send, rx, eUser, eKrx, eKboth, wireRTT []float64
		miss := 0
		for _, r := range readJSONL[rec](*dump) {
			w, ok := tr[uint32(r.ID)<<16|uint32(r.Seq)]
			if !ok || w.TX == 0 || w.RX == 0 {
				miss++
				continue
			}
			wr := w.RX - w.TX
			send = append(send, float64(w.TX-r.TX)/1e3) // the packet left this long after the prober read its clock
			rx = append(rx, float64(r.URX-w.RX)/1e3)    // the prober read its clock this long after the reply arrived
			wireRTT = append(wireRTT, float64(wr)/1e3)
			eUser = append(eUser, float64(r.URX-r.TX-wr)/1e3)
			if r.KRX != 0 {
				eKrx = append(eKrx, float64(r.KRX-r.TX-wr)/1e3)
			}
			if r.KRX != 0 && r.KTX != 0 {
				eKboth = append(eKboth, float64(r.KRX-r.KTX-wr)/1e3)
			}
		}
		fmt.Printf("  probes matched to the wire: %d (unmatched %d)\n", len(wireRTT), miss)
		row("wire RTT (µs)", wireRTT)
		row("send-side delay of a user stamp", send)
		row("receive-side delay of a user stamp", rx)
		fmt.Println("  error of the RTT a prober would report, against the wire (µs):")
		row("  both stamps taken in userspace", eUser)
		if len(eKrx) > 0 {
			row("  kernel receive + userspace send", eKrx)
		}
		if len(eKboth) > 0 {
			row("  kernel stamps for both ends", eKboth)
		}
	}
	if *mtr != "" {
		b, _ := os.ReadFile(*mtr)
		var doc struct{ Report struct{ Hubs []hub } }
		if json.Unmarshal(b, &doc) != nil {
			die("bad mtr json")
		}
		byHop := map[string][]float64{}
		for _, w := range tr {
			if w.TX != 0 && w.RX != 0 {
				byHop[w.Hop] = append(byHop[w.Hop], float64(w.RX-w.TX)/1e3)
			}
		}
		fmt.Printf("  %-12s %5s | %-30s | %-30s | diff (mtr - wire)\n", "hop", "n", "mtr  avg/best/wrst/sd (µs)", "wire avg/best/wrst/sd (µs)")
		hosts := []string{}
		for _, h := range doc.Report.Hubs {
			hosts = append(hosts, h.Host)
		}
		sort.Strings(hosts)
		for _, h := range doc.Report.Hubs {
			v := byHop[h.Host]
			if len(v) == 0 {
				continue
			}
			fmt.Printf("  %-12s %5d | %7.1f %7.1f %7.1f %5.1f | %7.1f %7.1f %7.1f %5.1f | avg %+6.1f  best %+6.1f  wrst %+7.1f\n", h.Host, len(v),
				h.Avg*1e3, h.Best*1e3, h.Wrst*1e3, h.StDev*1e3, mean(v), minOf(v), maxOf(v), stdev(v), h.Avg*1e3-mean(v), h.Best*1e3-minOf(v), h.Wrst*1e3-maxOf(v))
		}
	}
}

// measure runs a command repeatedly and reports what each run cost: wall time, CPU time (user+system) and peak memory of the process.
func cmdMeasure(args []string) {
	fs := flag.NewFlagSet("measure", flag.ExitOnError)
	n := fs.Int("n", 10, "runs")
	fs.Parse(args)
	cmd := fs.Args()
	if len(cmd) == 0 {
		die("measure -n N -- cmd args")
	}
	var wall, cpu, rss []float64
	for i := 0; i < *n; i++ {
		c := execCmd(cmd)
		t0 := time.Now()
		if err := c.Run(); err != nil {
			fmt.Fprintln(os.Stderr, "run:", err)
		}
		wall = append(wall, float64(time.Since(t0))/1e6)
		ru := c.ProcessState.SysUsage().(*syscall.Rusage)
		cpu = append(cpu, float64(ru.Utime.Nano()+ru.Stime.Nano())/1e6)
		rss = append(rss, float64(ru.Maxrss)/1024)
	}
	fmt.Printf("  wall ms p50 %.0f  p95 %.0f | cpu ms p50 %.1f  p95 %.1f | peak RSS MB p50 %.1f  max %.1f  (n=%d)\n",
		pct(wall, .5), pct(wall, .95), pct(cpu, .5), pct(cpu, .95), pct(rss, .5), maxOf(rss), *n)
}
