package main

import (
	"context"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Quiet windows. A browser run takes the CPU and the network link in bursts; a ping, a trace or a voice-quality test
// that runs beside it reports that burst as loss and jitter on the path. So a check that measures loss or jitter
// waits a while for running browsers to finish, a browser waits a while for those checks, and a result that
// overlapped one anyway says so in its load stamp (probe.browser_during), which the diagnosis reads as a busy agent.
// QUIET_WAIT_S (default 30, 0 turns it off) bounds each wait, so nothing is ever held back for long.

// quietTypes are the checks whose numbers a busy link or CPU changes: loss, jitter and round trips.
var quietTypes = map[string]bool{"ping": true, "traceroute": true, "perf": true, "a2a": true, "udp": true, "ntp": true}

var (
	quietRunning  atomic.Int64 // quiet-sensitive checks running now
	browsersBegun atomic.Int64 // browser runs started so far, to tell whether one began during a quiet check
)

// waitQuiet polls cond until it holds, ctx ends or limit passes; it reports how long it waited and whether cond held.
func waitQuiet(ctx context.Context, limit time.Duration, cond func() bool) (time.Duration, bool) {
	start := time.Now()
	if cond() {
		return 0, true
	}
	if limit <= 0 {
		return 0, false
	}
	t := time.NewTicker(200 * time.Millisecond)
	defer t.Stop()
	deadline := time.NewTimer(limit)
	defer deadline.Stop()
	for {
		select {
		case <-ctx.Done():
			return time.Since(start), cond()
		case <-deadline.C:
			return time.Since(start), cond()
		case <-t.C:
			if cond() {
				return time.Since(start), true
			}
		}
	}
}

// quietRun is what a check did about browsers around it.
type quietRun struct {
	sensitive bool
	waited    time.Duration
	busyStart bool  // a browser was running when the check began
	begun     int64 // browsersBegun when the check began
}

// beginQuiet is called just before a check starts. A sensitive check waits for running browsers (other than a
// browser slot this job itself holds: it never does, browsers are not sensitive) and is then counted as running;
// a browser waits for running sensitive checks.
func (a *Agent) beginQuiet(ctx context.Context, typ string, limit time.Duration) quietRun {
	if typ == "browser" {
		waitQuiet(ctx, limit, func() bool { return quietRunning.Load() == 0 })
		browsersBegun.Add(1)
		return quietRun{}
	}
	if !quietTypes[typ] {
		return quietRun{}
	}
	busy := func() bool { return len(a.browserSem) > 0 }
	waited, _ := waitQuiet(ctx, limit, func() bool { return !busy() })
	quietRunning.Add(1)
	return quietRun{sensitive: true, waited: waited, busyStart: busy(), begun: browsersBegun.Load()}
}

// end closes the window and adds what happened to the check's load stamp.
func (q quietRun) end(a *Agent, probe map[string]any) map[string]any {
	if !q.sensitive {
		return probe
	}
	quietRunning.Add(-1)
	during := q.busyStart || browsersBegun.Load() != q.begun || len(a.browserSem) > 0
	if probe == nil {
		probe = map[string]any{}
	}
	if q.waited >= time.Second {
		probe["quiet_wait_ms"] = q.waited.Milliseconds()
	}
	if during {
		probe["browser_during"] = true
		probe["busy"] = true
		const why = "a browser test ran on this agent at the same time, which adds loss and jitter of its own"
		switch r, _ := probe["reason"].(string); {
		case r == "":
			probe["reason"] = why
		case !strings.Contains(r, why):
			probe["reason"] = r + "; " + why
		}
	}
	return probe
}

// quietWait is QUIET_WAIT_S: how long one check waits for the others, 30 seconds unless set (0 turns waiting off).
func quietWait() time.Duration {
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("QUIET_WAIT_S"))); err == nil && n >= 0 {
		return time.Duration(min(n, 600)) * time.Second
	}
	return 30 * time.Second
}
