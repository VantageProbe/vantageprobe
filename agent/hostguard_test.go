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

func TestDeniedDestinations(t *testing.T) {
	ctx := context.Background()
	none := guardProbe(nil, false, nil)
	for _, target := range []string{"http://169.254.169.254/latest/meta-data/", "169.254.170.2:80", "[fe80::1]:80"} {
		if refuseDenied(ctx, Check{Type: "http", Target: target}, none) == nil {
			t.Errorf("%s should be refused by default", target)
		}
	}
	if refuseDenied(ctx, Check{Type: "http", Target: "https://203.0.113.9/"}, none) != nil {
		t.Error("an ordinary address is allowed")
	}
	if refuseDenied(ctx, Check{Type: "browser", Target: "http://169.254.169.254/"}, none) != nil {
		t.Error("types with no host target are not looked at")
	}
	if refuseDenied(ctx, Check{Type: "http", Target: "http://169.254.169.254/"}, guardProbe(map[string]string{"AGENT_ALLOW_LINK_LOCAL": "true"}, false, nil)) != nil {
		t.Error("the allow setting turns the default off")
	}
	custom := guardProbe(map[string]string{"AGENT_DENY_TARGETS": "10.0.0.0/8, 192.0.2.7 ,junk"}, false, nil)
	for target, bad := range map[string]bool{"http://10.4.5.6/": true, "192.0.2.7:443": true, "192.0.2.8:443": false, "172.16.0.1": false} {
		if got := refuseDenied(ctx, Check{Type: "tcp", Target: target}, custom) != nil; got != bad {
			t.Errorf("%s: refused=%v want %v", target, got, bad)
		}
	}
}

func TestAllowedTargetsOnly(t *testing.T) {
	ctx := context.Background()
	if refuseNotAllowed(ctx, Check{Type: "http", Target: "http://203.0.113.9/"}, guardProbe(nil, false, nil)) != nil {
		t.Error("nothing is refused while the list is not set")
	}
	p := guardProbe(map[string]string{"AGENT_ALLOW_TARGETS": "10.0.0.0/8, 192.0.2.7, *.example.test, Exact.example.org"}, false, nil)
	for target, refused := range map[string]bool{
		"http://10.4.5.6/":              false,
		"192.0.2.7:443":                 false,
		"192.0.2.8:443":                 true,
		"https://203.0.113.9/":          true,
		"https://a.b.example.test/x":    false,
		"https://EXACT.example.org/":    false,
		"[2001:db8::1]:80":              true,
		"https://unresolvable.invalid/": false, // cannot be reached, so the check reports the lookup itself
	} {
		if got := refuseNotAllowed(ctx, Check{Type: "http", Target: target}, p) != nil; got != refused {
			t.Errorf("%s: refused=%v want %v", target, got, refused)
		}
	}
	names := []string{"*.example.test", "exact.example.org"}
	for host, want := range map[string]bool{"a.example.test": true, "example.test": false, "notexample.test": false, "EXACT.example.org": true, "x.exact.example.org": false} {
		if nameAllowed(host, names) != want {
			t.Errorf("nameAllowed(%s) want %v", host, want)
		}
	}
	if refuseNotAllowed(ctx, Check{Type: "browser", Target: "http://203.0.113.9/"}, p) != nil {
		t.Error("types with no host target are not looked at")
	}
}
