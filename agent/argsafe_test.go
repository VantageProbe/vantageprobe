package main

import (
	"context"
	"strings"
	"testing"
)

func TestSafeArg(t *testing.T) {
	for _, ok := range []string{"example.com", "192.0.2.7", "2001:db8::1", "host-name.example", "shop/checkout.spec.ts", "a-b"} {
		if err := safeArg("target", ok); err != nil {
			t.Errorf("%q was refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "-F", "--filename=/etc/passwd", "-V", "a b", "host\nname", "x\x00y", " lead", "tab\there"} {
		if err := safeArg("target", bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

// A target that is an option never reaches mtr or ping: the check fails with a message, and nothing
// is read or run.
func TestOptionTargetsNeverStartATool(t *testing.T) {
	ctx := context.Background()
	if _, err := measurePath(ctx, "--filename=/etc/hostname", "icmp", 0, 1); err == nil || !strings.Contains(err.Error(), "option") {
		t.Fatalf("measurePath accepted an option as the target: %v", err)
	}
	out := runPing(ctx, Check{Target: "-V", Config: map[string]any{}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "option") {
		t.Fatalf("ping accepted an option as the target: %+v", out.Result)
	}
	if hops := traceToApp(ctx, "--help"); hops != nil {
		t.Fatalf("the endpoint trace accepted an option as the host: %+v", hops)
	}
}
