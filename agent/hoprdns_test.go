package main

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestPrivateHop(t *testing.T) {
	for ip, want := range map[string]bool{
		"10.1.2.3": true, "172.16.0.1": true, "192.168.1.1": true, "100.64.0.1": true, "169.254.1.1": true,
		"127.0.0.1": true, "fd00::1": true, "fe80::1": true,
		"8.8.8.8": false, "93.184.216.34": false, "172.32.0.1": false, "2606:4700::1": false, "nope": false,
	} {
		if got := privateHop(ip); got != want {
			t.Errorf("privateHop(%s) = %v, want %v", ip, got, want)
		}
	}
}

func TestNameHopsOnlyAsksAboutPrivateAddresses(t *testing.T) {
	old := lookupPTR
	defer func() { lookupPTR = old }()
	asked := map[string]int{}
	var mu sync.Mutex // names are looked up concurrently
	lookupPTR = func(_ context.Context, ip string) ([]string, error) {
		mu.Lock()
		asked[ip]++
		mu.Unlock()
		switch ip {
		case "10.0.0.1":
			return []string{"gw.corp.example."}, nil
		case "10.0.0.2":
			return nil, errors.New("no such host")
		}
		return []string{"public.example."}, nil
	}
	s := func(v string) *string { return &v }
	hops := []Hop{
		{Hop: 1, IP: s("10.0.0.1")},
		{Hop: 2, IP: s("10.0.0.2")},
		{Hop: 3},
		{Hop: 4, IP: s("8.8.8.8"), Alts: []HopAlt{{IP: "8.8.8.8"}, {IP: "10.0.0.1"}}},
	}
	nameHops(context.Background(), hops)
	if hops[0].RDNS != "gw.corp.example" {
		t.Errorf("name = %q (trailing dot must go)", hops[0].RDNS)
	}
	if hops[1].RDNS != "" || hops[2].RDNS != "" {
		t.Error("an address with no name, and a hop with no reply, stay empty")
	}
	if hops[3].RDNS != "" || hops[3].Alts[0].RDNS != "" {
		t.Error("a public address is never looked up by the agent")
	}
	if hops[3].Alts[1].RDNS != "gw.corp.example" {
		t.Error("an alternative router is named too")
	}
	if asked["8.8.8.8"] != 0 || asked["10.0.0.1"] != 1 {
		t.Errorf("lookups = %v: private only, once per address", asked)
	}
}

func TestSlowResolverDoesNotHoldTheResultBack(t *testing.T) {
	old := lookupPTR
	defer func() { lookupPTR = old }()
	lookupPTR = func(ctx context.Context, _ string) ([]string, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	ip := "10.9.9.9"
	hops := []Hop{{Hop: 1, IP: &ip}}
	start := time.Now()
	nameHops(context.Background(), hops)
	if d := time.Since(start); d > hopNameTimeout+time.Second {
		t.Errorf("took %v", d)
	}
	if hops[0].RDNS != "" {
		t.Error("no name expected")
	}
}
