//go:build linux && rawnet

package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"strconv"
	"testing"
	"time"
)

// These need raw sockets (root or CAP_NET_RAW), so they run only when asked for:
//
//	go test -tags rawnet -run Raw .
//
// They probe the loopback address, where the destination is one hop away, and check what each protocol's destination does.

func rawTrace(t *testing.T, proto string, port int) []Hop {
	t.Helper()
	if r := nativeTransportUnavailable(); r != "" {
		t.Skip(r)
	}
	t.Setenv("TRACE_INTERVAL_MS", "50")
	t.Setenv("TRACE_TIMEOUT_MS", "300")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	hops, fallback, err := measureFlowNative(ctx, "127.0.0.1", proto, port, 5, 0)
	if err != nil || fallback {
		t.Fatalf("%s: err=%v fallback=%v", proto, err, fallback)
	}
	return hops
}

func TestRawTraceLoopback(t *testing.T) {
	for _, c := range []struct {
		proto string
		port  int
	}{{"icmp", 0}, {"udp", 33434}, {"tcp", 9}} { // port 9 is closed, so the destination answers with a reset
		hops := rawTrace(t, c.proto, c.port)
		if len(hops) != 1 || hops[0].IP == nil || *hops[0].IP != "127.0.0.1" || hops[0].LossPct != 0 || hops[0].Sent != 5 {
			t.Errorf("%s: %+v", c.proto, hops)
			continue
		}
		if hops[0].AvgMs <= 0 || hops[0].AvgMs > 50 {
			t.Errorf("%s: loopback round trip %v ms", c.proto, hops[0].AvgMs)
		}
	}
}

func TestRawPingLoopback(t *testing.T) {
	if r := nativeTransportUnavailable(); r != "" {
		t.Skip(r)
	}
	t.Setenv("TRACE_ENGINE", "auto")
	st, ok, err := pingEngine(context.Background(), "127.0.0.1", 5)
	if !ok || err != nil || st.Received != 5 || st.AvgMs <= 0 || st.AvgMs > 50 {
		t.Fatalf("%+v ok=%v err=%v", st, ok, err)
	}
}

func TestRawTraceTCPOpenPort(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	hops := rawTrace(t, "tcp", l.Addr().(*net.TCPAddr).Port) // a listener answers with SYN-ACK
	if len(hops) != 1 || hops[0].IP == nil || hops[0].LossPct != 0 {
		t.Fatalf("%+v", hops)
	}
}

func TestRawPathMTULoopback(t *testing.T) {
	if r := nativeTransportUnavailable(); r != "" {
		t.Skip(r)
	}
	t.Setenv("TRACE_ENGINE", "auto") // the suite pins mtr
	res, ok := measurePathMTUNative(net.IPv4(127, 0, 0, 1))
	if !ok || res.Error != "" || res.Bytes != mtuCeiling {
		t.Fatalf("%+v ok=%v", res, ok)
	}
}

// TestRawDriver is for agent/bench: it runs the real engine against PROBE_DST and writes the result, so the harness can set it against
// the kernel's own record of the packets. It does nothing unless PROBE_DST is set.
//
//	PROBE_DST=10.9.9.9 PROBE_PROTO=icmp PROBE_CYCLES=200 PROBE_OUT=hops.json TRACE_INTERVAL_MS=20 ./agent.test -test.run RawDriver
func TestRawDriver(t *testing.T) {
	dst := os.Getenv("PROBE_DST")
	if dst == "" {
		t.Skip("PROBE_DST not set")
	}
	t.Setenv("TRACE_ENGINE", "native")
	cycles, _ := strconv.Atoi(os.Getenv("PROBE_CYCLES"))
	if cycles == 0 {
		cycles = 10
	}
	flows, _ := strconv.Atoi(os.Getenv("PROBE_FLOWS"))
	ctx := context.Background()
	out := map[string]any{}
	start := time.Now()
	if os.Getenv("PROBE_MTU") != "" {
		out["mtu"] = measurePathMTU(ctx, dst)
	} else {
		proto := os.Getenv("PROBE_PROTO")
		hops, mp, err := measureFlows(ctx, dst, proto, -1, cycles, max(flows, 1))
		if err != nil {
			t.Fatal(err)
		}
		hubs := make([]map[string]any, 0, len(hops))
		for _, h := range hops {
			host := "???"
			if h.IP != nil {
				host = *h.IP
			}
			hubs = append(hubs, map[string]any{"count": h.Hop, "host": host, "Loss%": h.LossPct, "Snt": h.Sent, "Last": h.LastMs, "Avg": h.AvgMs,
				"Best": h.BestMs, "Wrst": h.WorstMs, "StDev": h.StdevMs, "alts": h.Alts})
		}
		out["report"] = map[string]any{"hubs": hubs}
		out["multipath"] = mp
	}
	out["wall_ms"] = float64(time.Since(start)) / 1e6
	b, _ := json.Marshal(out)
	if err := os.WriteFile(os.Getenv("PROBE_OUT"), b, 0o644); err != nil {
		t.Fatal(err)
	}
}
