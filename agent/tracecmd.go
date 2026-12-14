package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

// runTraceCommand is `vantageprobe-agent trace`: one trace of a target by the built-in prober and by mtr, from the network this process is in,
// printed side by side with where it runs. For telling a prober problem from a network one (a container's network, a firewall) without
// waiting for a check. It sends probes and prints; nothing is reported to the control plane.
func runTraceCommand(ctx context.Context, args []string, out io.Writer) int {
	fs := flag.NewFlagSet("trace", flag.ContinueOnError)
	fs.SetOutput(out)
	target := fs.String("target", "", "host or IPv4 address to trace")
	protocol := fs.String("protocol", "tcp", "icmp, udp or tcp")
	port := fs.Int("port", 443, "destination port (tcp, udp)")
	cycles := fs.Int("cycles", 10, "probes per hop")
	localPort := fs.Int("local-port", 0, "source port of the flow (tcp, udp); 0 picks one")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *target == "" && fs.NArg() > 0 {
		*target = fs.Arg(0)
	}
	if *target == "" {
		fmt.Fprintln(out, "usage: vantageprobe-agent trace [-protocol tcp|icmp|udp] [-port 443] [-cycles 10] [-local-port N] <target>")
		return 2
	}
	p := realNetProbe()
	fmt.Fprintf(out, "where this runs: network=%s in_container=%v trace_netns=%q\n", detectNetwork(p), inContainer(p), os.Getenv("TRACE_NETNS"))
	if ok, why := nativeEngineStatus(); ok {
		fmt.Fprintln(out, "built-in prober: usable")
	} else {
		fmt.Fprintf(out, "built-in prober: not used (%s)\n", why)
	}
	os.Setenv("TRACE_DEBUG", "1")
	fmt.Fprintln(out, "\n== built-in prober (probe debug lines go to the log on stderr)")
	os.Setenv("TRACE_ENGINE", "native")
	start := time.Now()
	hops, err := measureFlow(ctx, *target, *protocol, *port, *cycles, *localPort)
	printHops(out, hops, err, time.Since(start))
	fmt.Fprintln(out, "\n== mtr")
	os.Setenv("TRACE_ENGINE", "mtr")
	start = time.Now()
	hops, err = measureFlow(ctx, *target, *protocol, *port, *cycles, *localPort)
	printHops(out, hops, err, time.Since(start))
	return 0
}

func printHops(out io.Writer, hops []Hop, err error, took time.Duration) {
	if err != nil {
		fmt.Fprintf(out, "failed after %s: %v\n", took.Round(time.Millisecond), err)
		return
	}
	fmt.Fprintf(out, "%-4s %-18s %7s %5s %8s %8s\n", "hop", "address", "loss%", "sent", "avg ms", "best ms")
	for _, h := range hops {
		ip := "(no reply)"
		if h.IP != nil {
			ip = *h.IP
		}
		fmt.Fprintf(out, "%-4d %-18s %7.1f %5d %8.2f %8.2f\n", h.Hop, ip, h.LossPct, h.Sent, h.AvgMs, h.BestMs)
	}
	fmt.Fprintf(out, "(%s)\n", strings.TrimSpace(took.Round(time.Millisecond).String()))
}
