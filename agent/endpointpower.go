package main

import (
	"log"
	"time"
)

// A laptop on battery should not lose its charge to monitoring. On battery the endpoint agent reports half as often and traces
// the route to an app only after a failure; below ENDPOINT_LOW_BATTERY_PCT (20 by default) it reports a quarter as often and
// does not trace at all. On mains power, or on a machine without a battery, nothing changes. It tells the control plane which
// state it is in and how often it now reports, so a device saving its battery is not shown as offline.
// ENDPOINT_BATTERY_SAVER=false turns this off.

type powerState string

const (
	powerAC      powerState = "ac"      // plugged in, or no battery
	powerBattery powerState = "battery" // on battery
	powerLow     powerState = "low"     // on battery, at or below the low mark
)

type powerPlan struct {
	State  powerState
	Factor int // intervals (samples and tests) are multiplied by this
}

// planPower decides from the charge and whether the machine is plugged in. Unknown (nil) counts as plugged in: a desktop, or a
// battery that cannot be read, must not be slowed down.
func planPower(pct *int, plugged *bool, lowPct int, enabled bool) powerPlan {
	if !enabled || pct == nil || plugged == nil || *plugged {
		return powerPlan{State: powerAC, Factor: 1}
	}
	if *pct <= lowPct {
		return powerPlan{State: powerLow, Factor: 4}
	}
	return powerPlan{State: powerBattery, Factor: 2}
}

// traceAllowed says whether a route trace may run now: always on mains power, only after a failure on battery, never when low.
func (p powerPlan) traceAllowed(failed bool) bool {
	switch p.State {
	case powerLow:
		return false
	case powerBattery:
		return failed
	}
	return true
}

func (p powerPlan) stretch(d time.Duration) time.Duration {
	return d * time.Duration(max(1, p.Factor))
}

// setPower records the plan for the newest sample and says so in the log when it changes.
func (e *endpointAgent) setPower(s EndpointSample) {
	p := planPower(s.Battery, s.Charging, e.lowBattery, e.batterySaver)
	if p.State != e.power.State && e.power.State != "" {
		switch p.State {
		case powerAC:
			log.Printf("on mains power: reporting every %s again", e.interval)
		case powerBattery:
			log.Printf("on battery (%d%%): reporting every %s and tracing routes only after a failure", *s.Battery, p.stretch(e.interval))
		case powerLow:
			log.Printf("battery low (%d%%): reporting every %s and not tracing routes", *s.Battery, p.stretch(e.interval))
		}
	}
	e.power = p
}
