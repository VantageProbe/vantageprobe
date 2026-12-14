package main

import (
	"context"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func TestPlanPower(t *testing.T) {
	yes, no := true, false
	pct := func(n int) *int { return &n }
	for _, c := range []struct {
		name    string
		pct     *int
		plugged *bool
		enabled bool
		want    powerState
		factor  int
	}{
		{"desktop: no battery", nil, nil, true, powerAC, 1},
		{"battery that cannot be read", pct(50), nil, true, powerAC, 1},
		{"plugged in, charging", pct(40), &yes, true, powerAC, 1},
		{"plugged in, low but charging", pct(5), &yes, true, powerAC, 1},
		{"on battery", pct(80), &no, true, powerBattery, 2},
		{"on battery, just above the mark", pct(21), &no, true, powerBattery, 2},
		{"on battery, at the mark", pct(20), &no, true, powerLow, 4},
		{"on battery, nearly empty", pct(3), &no, true, powerLow, 4},
		{"saver turned off", pct(3), &no, false, powerAC, 1},
	} {
		p := planPower(c.pct, c.plugged, 20, c.enabled)
		if p.State != c.want || p.Factor != c.factor {
			t.Errorf("%s: got %s ×%d, want %s ×%d", c.name, p.State, p.Factor, c.want, c.factor)
		}
	}
}

func TestPowerTraceAndStretch(t *testing.T) {
	ac, bat, low := powerPlan{powerAC, 1}, powerPlan{powerBattery, 2}, powerPlan{powerLow, 4}
	if !ac.traceAllowed(false) || !ac.traceAllowed(true) {
		t.Error("on mains power routes are traced as usual")
	}
	if bat.traceAllowed(false) || !bat.traceAllowed(true) {
		t.Error("on battery a route is traced only after a failure")
	}
	if low.traceAllowed(true) {
		t.Error("with the battery low no route is traced")
	}
	if low.stretch(time.Minute) != 4*time.Minute || (powerPlan{}).stretch(time.Minute) != time.Minute {
		t.Error("stretch")
	}
}

func TestPmsetReadsWherePowerComesFrom(t *testing.T) {
	// a full battery on the charger says "charged" or "AC attached; not charging"; on battery a Mac may still say "charging" for a moment
	for _, c := range []struct {
		in      string
		plugged bool
	}{
		{"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true", true},
		{"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; AC attached; not charging present: true", true},
		{"Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; discharging; 3:40 remaining present: true", false},
		{"Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; charging; (no estimate) present: true", false},
	} {
		_, p := parsePmset(c.in)
		if p == nil || *p != c.plugged {
			t.Errorf("%q: plugged %v, want %v", c.in, p, c.plugged)
		}
	}
}

// On battery the agent reports less often, skips tests until their stretched interval, and tells the control plane.
func TestEndpointOnBatteryReportsLessAndSaysSo(t *testing.T) {
	site := httptest.NewServer(nil)
	defer site.Close()
	cp := &fakeCP{target: site.URL}
	srv := httptest.NewServer(cp.handler())
	defer srv.Close()
	charge, plugged := 15, false
	col := collectors{ifaces: func() []string { return nil }, battery: func(ctx context.Context) (*int, *bool) { return &charge, &plugged }}
	e := &endpointAgent{url: srv.URL, statePth: filepath.Join(t.TempDir(), "e.json"), enroll: "team-token", client: srv.Client(), col: col,
		lastRun: map[string]time.Time{}, interval: time.Minute, dnsProbe: "localhost", batterySaver: true, lowBattery: 20}
	ctx := context.Background()
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if e.power.State != powerLow {
		t.Fatalf("state %s", e.power.State)
	}
	pw := cp.checkins[0]["power"].(map[string]any)
	if pw["state"] != "low" || pw["interval_s"].(float64) != 240 {
		t.Fatalf("power reported: %v", pw)
	}
	// the control plane said every 10 s, tests every 30 s: a test that ran 90 s ago is not due at ×4 (120 s)
	e.lastRun["t-home"] = time.Now().Add(-90 * time.Second)
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if r, _ := cp.checkins[1]["results"].([]any); len(r) != 0 {
		t.Fatalf("a test ran before its stretched interval: %v", r)
	}
	if pw := cp.checkins[1]["power"].(map[string]any); pw["interval_s"].(float64) != 40 {
		t.Fatalf("after the control plane set 10 s, ×4 is 40 s: %v", pw)
	}
	plugged = true
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if pw := cp.checkins[2]["power"].(map[string]any); pw["state"] != "ac" || pw["interval_s"].(float64) != 10 {
		t.Fatalf("back on mains power: %v", pw)
	}
	if r, _ := cp.checkins[2]["results"].([]any); len(r) != 1 {
		t.Fatalf("on mains power the test is due again: %v", cp.checkins[2]["results"])
	}
}
