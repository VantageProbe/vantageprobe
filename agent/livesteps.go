package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// liveBoard is the steps.json of a check that runs its steps inside the agent (an API check), written to the same live folder
// the Playwright fixture writes for a browser check, so one sender (streamLive) serves both. Every method is safe on a nil
// board: a scheduled run has none and the check code calls it all the same.
type liveBoard struct {
	mu      sync.Mutex
	dir     string
	steps   []liveStep
	secrets []string // values fetched from another system, never shown on the live page
}

type liveStep struct {
	Step  string `json:"step"`
	State string `json:"state"` // running, done or failed
	Ms    int64  `json:"ms"`
	Error string `json:"error,omitempty"`
	Of    int    `json:"of,omitempty"`   // how many steps the check has, when the check knows
	Prep  bool   `json:"prep,omitempty"` // getting ready before the first step (starting the browser): not one of the check's steps
}

type liveBoardKey struct{}

func withLiveBoard(ctx context.Context, b *liveBoard) context.Context {
	return context.WithValue(ctx, liveBoardKey{}, b)
}

func liveBoardFrom(ctx context.Context) *liveBoard {
	b, _ := ctx.Value(liveBoardKey{}).(*liveBoard)
	return b
}

// start says step name (of the check's total) is running and returns its place for finish.
func (b *liveBoard) start(name string, of int) int {
	if b == nil {
		return -1
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.steps = append(b.steps, liveStep{Step: name, State: "running", Of: of})
	b.write()
	return len(b.steps) - 1
}

// finish closes step i: done when errText is empty, failed with that error otherwise.
func (b *liveBoard) finish(i int, ms int64, errText string) {
	if b == nil || i < 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if i >= len(b.steps) {
		return
	}
	s := &b.steps[i]
	s.Ms, s.State = ms, "done"
	if errText != "" {
		s.State, s.Error = "failed", liveErrorText(errText, b.secrets)
	}
	b.write()
}

// write replaces steps.json in one move, so the sender never reads half a file. Best effort: a live view never affects the run.
func (b *liveBoard) write() {
	data, err := json.Marshal(b.steps)
	if err != nil {
		return
	}
	tmp := filepath.Join(b.dir, "steps.json.tmp")
	if os.WriteFile(tmp, data, 0o600) == nil {
		_ = os.Rename(tmp, filepath.Join(b.dir, "steps.json"))
	}
}

// liveErrorText is the first line of an error, without colour codes, credentials or the given secret values, cut to 300 characters.
func liveErrorText(s string, secrets []string) string {
	s = ansiCodes.ReplaceAllString(s, "")
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	s = scrubText(strings.TrimSpace(s))
	for _, v := range secrets {
		if len(v) >= 4 {
			s = strings.ReplaceAll(s, v, redacted)
		}
	}
	if r := []rune(s); len(r) > 300 {
		s = string(r[:299]) + "…"
	}
	return s
}
