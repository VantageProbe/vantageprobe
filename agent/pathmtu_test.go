package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// a path that carries packets up to limit; announce says whether the refusal is sent back, hint
// whether it names the limit
func fakePath(limit int, announce, hint bool, calls *[]int) func(int) mtuProbe {
	return func(size int) mtuProbe {
		*calls = append(*calls, size)
		switch {
		case size <= limit:
			return mtuProbe{OK: true}
		case announce && hint:
			return mtuProbe{Frag: true, MTU: limit}
		case announce:
			return mtuProbe{Frag: true}
		}
		return mtuProbe{}
	}
}

func TestSearchMTUFindsTheLimit(t *testing.T) {
	for _, limit := range []int{1500, 1492, 1480, 1400, 1280, 800, 577, 576} {
		var calls []int
		r := searchMTU(fakePath(limit, true, false, &calls), mtuFloor, mtuCeiling)
		if r.Bytes != limit || r.Error != "" || r.Silent {
			t.Fatalf("limit %d: %+v", limit, r)
		}
		if limit < mtuCeiling && len(calls) > 14 {
			t.Fatalf("limit %d took %d packets", limit, len(calls))
		}
	}
}

func TestSearchMTUUsesTheLimitARouterAnnounces(t *testing.T) {
	var plain, hinted []int
	a := searchMTU(fakePath(1400, true, false, &plain), mtuFloor, mtuCeiling)
	b := searchMTU(fakePath(1400, true, true, &hinted), mtuFloor, mtuCeiling)
	if a.Bytes != 1400 || b.Bytes != 1400 || b.Hint != 1400 {
		t.Fatalf("%+v %+v", a, b)
	}
	if len(hinted) >= len(plain) {
		t.Fatalf("a hint saves packets: %d vs %d", len(hinted), len(plain))
	}
}

func TestSearchMTUStopsOnceTheAnnouncedLimitIsConfirmed(t *testing.T) {
	var calls []int
	r := searchMTU(fakePath(1400, true, true, &calls), mtuFloor, mtuCeiling)
	// the floor, the ceiling (refused, limit named), then the named size: three packets, not a search of the 100 sizes in between
	if r.Bytes != 1400 || r.Hint != 1400 || r.Silent || len(calls) != 3 {
		t.Fatalf("%+v after %v", r, calls)
	}
}

func TestSearchMTUSaysWhenLargePacketsVanishSilently(t *testing.T) {
	var calls []int
	r := searchMTU(fakePath(1400, false, false, &calls), mtuFloor, mtuCeiling)
	if r.Bytes != 1400 || !r.Silent {
		t.Fatalf("a black hole: %+v", r)
	}
	var c2 []int
	if r := searchMTU(fakePath(1400, true, false, &c2), mtuFloor, mtuCeiling); r.Silent {
		t.Fatalf("announced refusals are not silent: %+v", r)
	}
}

func TestSearchMTUDoesNotMistakeOneLostPacketForALimit(t *testing.T) {
	dropped := false
	probe := func(size int) mtuProbe {
		if size == 1500 && !dropped {
			dropped = true
			return mtuProbe{}
		}
		return mtuProbe{OK: true}
	}
	if r := searchMTU(probe, mtuFloor, mtuCeiling); r.Bytes != 1500 || r.Silent {
		t.Fatalf("asked again before believing it: %+v", r)
	}
}

func TestSearchMTUGivesUpWhenTheTargetNeverAnswers(t *testing.T) {
	r := searchMTU(func(int) mtuProbe { return mtuProbe{} }, mtuFloor, mtuCeiling)
	if r.Bytes != 0 || !strings.Contains(r.Error, "576 byte") {
		t.Fatalf("%+v", r)
	}
}

func TestParseMTUProbeReadsEachPing(t *testing.T) {
	cases := []struct {
		name, out string
		err       error
		want      mtuProbe
	}{
		{"linux reply", "64 bytes from 203.0.113.9: icmp_seq=1 ttl=57 time=12.1 ms\n\n--- 1 packets transmitted, 1 received, 0% packet loss", nil, mtuProbe{OK: true}},
		{"linux local", "ping: local error: message too long, mtu=1500", os.ErrInvalid, mtuProbe{Frag: true, MTU: 1500}},
		{"linux router", "From 10.0.0.1 icmp_seq=1 Frag needed and DF set (mtu = 1400)", os.ErrInvalid, mtuProbe{Frag: true, MTU: 1400}},
		{"windows", "Reply from 10.0.0.1: Packet needs to be fragmented but DF set.", nil, mtuProbe{Frag: true}},
		{"mac", "ping: sendto: Message too long", os.ErrInvalid, mtuProbe{Frag: true}},
		{"silence", "1 packets transmitted, 0 received, 100% packet loss", os.ErrInvalid, mtuProbe{Err: os.ErrInvalid}},
		{"unreachable", "From 10.0.0.1 icmp_seq=1 Destination Host Unreachable", os.ErrInvalid, mtuProbe{Err: os.ErrInvalid}},
	}
	for _, c := range cases {
		got := parseMTUProbe(c.out, c.err)
		if got.OK != c.want.OK || got.Frag != c.want.Frag || got.MTU != c.want.MTU {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

// A ping that behaves like a path with a 1400 byte limit that announces it, to check the real
// command line the agent builds.
const fakePing = `#!/bin/sh
echo "$*" >> "$PING_LOG"
while [ $# -gt 0 ]; do case "$1" in -s) S="$2"; shift;; esac; shift; done
if [ $((S + 28)) -gt 1400 ]; then echo "From 10.0.0.1 icmp_seq=1 Frag needed and DF set (mtu = 1400)"; exit 1; fi
echo "$((S + 8)) bytes from 203.0.113.9: icmp_seq=1 ttl=57 time=12.1 ms"
`

func TestRunTracerouteMeasuresPathMTUWhenAsked(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ping"), []byte(fakePing), 0o755); err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(dir, "log")
	t.Setenv("PING_LOG", log)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	bin, _ := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)

	out := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "203.0.113.9", Config: map[string]any{"mtu": true}})
	var data struct {
		MTU *PathMTU `json:"mtu"`
	}
	if err := json.Unmarshal(out.Result.Data, &data); err != nil || data.MTU == nil || data.MTU.Bytes != 1400 || data.MTU.Silent {
		t.Fatalf("data: %s (%v)", out.Result.Data, err)
	}
	args, _ := os.ReadFile(log)
	if !strings.Contains(string(args), "-M do") {
		t.Fatalf("the probes set the don't-fragment bit: %s", args)
	}
	plain := runTraceroute(context.Background(), Check{Type: "traceroute", Target: "8.8.8.8"})
	if strings.Contains(string(plain.Result.Data), `"mtu"`) {
		t.Fatalf("not measured unless asked: %s", plain.Result.Data)
	}
	v6 := measurePathMTU(context.Background(), "2001:db8::1")
	if !strings.Contains(v6.Error, "IPv4") {
		t.Fatalf("%+v", v6)
	}
}
