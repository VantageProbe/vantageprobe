package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// A person who pressed Run now on a browser check watches it happen: which step is running, the
// steps already done with their
// times, and a small picture of the page about once a second. The Playwright fixture writes
// steps.json and frame.jpg into
// MONITOR_LIVE_DIR; this sends whatever changed to the control plane while the test runs. Only
// on-demand runs of browser checks
// are streamed (the control plane says so with live: true), and a send that fails never affects the
// run.

type livePost struct {
	Steps json.RawMessage `json:"steps,omitempty"`
	Frame string          `json:"frame,omitempty"` // base64 JPEG
}

// streamLive starts sending and returns a stop function that sends once more and waits for the
// sender to finish. first names what happens before the first step (starting the browser).
func (a *Agent) streamLive(ctx context.Context, jobID int64, dir, first string, every time.Duration) (stop func()) {
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		var lastSteps []byte
		var lastFrame time.Time
		// The page the person is looking at fills in the moment the test starts, not when the browser has drawn its first picture.
		initial, _ := json.Marshal([]liveStep{{Step: first, State: "running", Prep: true}})
		sentInitial := false
		send := func() {
			var p livePost
			var frame []byte
			if b, err := os.ReadFile(filepath.Join(dir, "steps.json")); err == nil && len(b) > 1 && string(b) != string(lastSteps) && json.Valid(b) {
				lastSteps, p.Steps = b, scrubLiveErrors(b)
			}
			if st, err := os.Stat(filepath.Join(dir, "frame.jpg")); err == nil && st.ModTime().After(lastFrame) && st.Size() < 400<<10 {
				// A picture the test is still writing (empty, or shorter than the file will be) is left for the next look: marking it as
				// seen would drop the finished one when the clock is too coarse to tell the two apart.
				if b, err := os.ReadFile(filepath.Join(dir, "frame.jpg")); err == nil && len(b) > 3 && int64(len(b)) == st.Size() {
					lastFrame, frame = st.ModTime(), b
				}
			}
			if p.Steps == nil && frame == nil && !sentInitial {
				p.Steps, sentInitial = initial, true
			}
			if p.Steps == nil && frame == nil {
				return
			}
			sentInitial = true
			// the channel first (no request per picture, no base64); what it could not take goes over HTTP
			if frame != nil && a.ch.sendFrame(frameKindJob, itoa(jobID), frame) {
				frame = nil
			}
			if p.Steps != nil && a.ch.sendSteps(jobID, p.Steps) {
				p.Steps = nil
			}
			if frame != nil {
				p.Frame = base64.StdEncoding.EncodeToString(frame)
			}
			if p.Steps == nil && p.Frame == "" {
				return
			}
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			if code, err := a.call(cctx, a.api, "POST", "/api/v1/agent/jobs/"+itoa(jobID)+"/live", p, nil); err == nil && code >= 400 && code != http.StatusTooManyRequests {
				log.Printf("live view for job %d refused (HTTP %d); stopping it", jobID, code)
			}
		}
		send() // at once
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-done:
				send()
				return
			case <-ctx.Done():
				return
			case <-t.C:
				send()
			}
		}
	}()
	return func() { close(done); <-finished }
}

// scrubLiveErrors passes every step's error through liveErrorText: the browser test writes its own steps.json, and a failure
// message can quote what the page or the test held.
func scrubLiveErrors(b []byte) json.RawMessage {
	var steps []map[string]any
	if json.Unmarshal(b, &steps) != nil {
		return b
	}
	changed := false
	for _, st := range steps {
		if e, ok := st["error"].(string); ok {
			st["error"], changed = liveErrorText(e, nil), true
		}
	}
	if !changed {
		return b
	}
	if out, err := json.Marshal(steps); err == nil {
		return out
	}
	return b
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// watchCancel asks the control plane whether the person who started this on-demand test cancelled it, and calls onCancel when they
// did: at once when the channel says so, and otherwise once a second (every ten seconds while the channel is open, as a safety net).
// It returns a function that stops the watching. A failed question is ignored: the test simply carries on.
func (a *Agent) watchCancel(ctx context.Context, jobID int64, onCancel func()) (stop func()) {
	done := make(chan struct{})
	finished := make(chan struct{})
	kick, unlisten := a.ch.listen("cancel", jobID)
	go func() {
		defer close(finished)
		defer unlisten()
		t := time.NewTicker(time.Second)
		defer t.Stop()
		var asked time.Time
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-kick: // asked now, whatever the last answer was
			case <-t.C:
				if a.ch.up() && time.Since(asked) < channelSafetyAsk {
					continue
				}
			}
			asked = time.Now()
			var r struct {
				Cancelled bool `json:"cancelled"`
			}
			cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
			code, err := a.call(cctx, a.api, "GET", "/api/v1/agent/jobs/"+itoa(jobID)+"/cancelled", nil, &r)
			cancel()
			if err == nil && code == http.StatusOK && r.Cancelled {
				onCancel()
				return
			}
		}
	}()
	return func() { close(done); <-finished }
}

// watchViewer is the live view of a scheduled run: nobody asked for it, so nothing is sent until the control plane says someone has the
// run's page open. It asks every few seconds; while the answer is yes it streams (steps, and pictures through a file named watch in dir,
// which the browser test looks for), and when they leave it stops again. Every question that fails counts as "no". The returned function
// stops it all.
func (a *Agent) watchViewer(ctx context.Context, jobID int64, dir, first string, ask time.Duration) (stop func()) {
	done := make(chan struct{})
	finished := make(chan struct{})
	mark := filepath.Join(dir, "watch")
	kick, unlisten := a.ch.listen("watch", jobID)
	go func() {
		defer close(finished)
		defer unlisten()
		var asked time.Time
		var stopStream func()
		end := func() {
			if stopStream != nil {
				stopStream()
				stopStream = nil
				_ = os.Remove(mark)
			}
		}
		defer end()
		t := time.NewTicker(ask)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-kick: // someone has just opened the run's page: ask now
			case <-t.C:
				if a.ch.up() && time.Since(asked) < channelSafetyAsk {
					continue
				}
			}
			asked = time.Now()
			var r struct {
				Watched bool `json:"watched"`
			}
			cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
			code, err := a.call(cctx, a.api, "GET", "/api/v1/agent/jobs/"+itoa(jobID)+"/watched", nil, &r)
			cancel()
			watched := err == nil && code == http.StatusOK && r.Watched
			if watched && stopStream == nil {
				_ = os.WriteFile(mark, nil, 0o644)
				stopStream = a.streamLive(ctx, jobID, dir, first, time.Second)
			} else if !watched {
				end()
			}
		}
	}()
	return func() { close(done); <-finished }
}
