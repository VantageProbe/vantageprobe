package main

import (
	"context"
	"strings"
	"testing"
)

func guardProbe(env map[string]string, container bool, ifaces []string) netProbe {
	return netProbe{
		exists:  func(p string) bool { return container && p == "/.dockerenv" },
		read:    func(string) string { return "" },
		getenv:  func(k string) string { return env[k] },
		ifaces:  func() []string { return ifaces },
		nsenter: func() bool { return false },
	}
}

func TestHostGuardAppliesOnlyToAContainerOnTheHostNetwork(t *testing.T) {
	hostNet := []string{"eth0", "docker0"}
	if !hostGuardOn(guardProbe(nil, true, hostNet)) {
		t.Error("a container on the host network is guarded")
	}
	if hostGuardOn(guardProbe(nil, true, []string{"eth0"})) {
		t.Error("a container with its own network: loopback is its own, nothing to guard")
	}
	if hostGuardOn(guardProbe(nil, false, hostNet)) {
		t.Error("an agent that is not in a container may watch its own machine's services")
	}
	if hostGuardOn(guardProbe(map[string]string{"AGENT_ALLOW_LOOPBACK": "true"}, true, hostNet)) {
		t.Error("the allow setting turns the guard off")
	}
}

func TestLoopbackTargets(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		target string
		bad    bool
	}{
		{"http://localhost:8080/health", true},
		{"https://127.0.0.1/", true},
		{"127.0.0.2:5432", true},
		{"[::1]:22", true},
		{"0.0.0.0:80", true},
		{"admin.localhost", true},
		{"http://10.1.2.3/", false},
		{"https://203.0.113.9:8443", false},
		{"", false},
	} {
		if got := loopbackTarget(ctx, c.target) != ""; got != c.bad {
			t.Errorf("%q: got %v want %v", c.target, got, c.bad)
		}
	}
}

func TestRefuseLoopbackNamesTheFix(t *testing.T) {
	p := guardProbe(nil, true, []string{"eth0", "docker0"})
	err := refuseLoopback(context.Background(), Check{Type: "tcp", Target: "localhost:5432"}, p)
	if err == nil || !strings.Contains(err.Error(), "AGENT_ALLOW_LOOPBACK") {
		t.Fatalf("got %v", err)
	}
	if refuseLoopback(context.Background(), Check{Type: "browser", Target: "http://localhost:3000"}, p) != nil {
		t.Error("a browser check's target is the page under test, not checked here")
	}
	if refuseLoopback(context.Background(), Check{Type: "http", Target: "https://203.0.113.9/"}, p) != nil {
		t.Error("a real address is fine")
	}
}
