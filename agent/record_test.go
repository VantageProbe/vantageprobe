package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// A stand-in for node: reads what the agent sends it, keeps it in a file, and prints a picture, a step, a drop-down and a page change.
const fakeNode = `#!/bin/sh
echo "RUNTIME=$(cat "$VANTAGEPROBE_RUNTIME_DIR/vantageprobe-steps.ts")" >> "$RECORD_LOG"
echo '{"t":"ready"}'
echo '{"t":"frame","jpeg":"/9j/AAAA"}'
echo '{"t":"step","step":{"action":"goto","name":"Open the page","value":"https://shop.example.com/"}}'
echo '{"t":"choice","choice":{"options":[{"label":"France"}],"index":0,"x":1,"y":2,"w":3,"h":4}}'
echo '{"t":"nav","url":"https://shop.example.com/","title":"Shop"}'
echo '{"t":"result","result":{"k":"step","run":1,"i":0,"state":"ok","ms":12}}'
while IFS= read -r line; do
  echo "$line" >> "$RECORD_LOG"
  case "$line" in *'"t":"stop"'*) exit 0;; esac
done
`

type fakeControl struct {
	failFirst int // how many state posts are refused with a 503 before one is taken
	mu        sync.Mutex
	states    []recordPost
	inputs    int // how many times inputs was asked
	end       bool
}

func (f *fakeControl) handler(events []json.RawMessage) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/agent/record/s1/state", func(w http.ResponseWriter, r *http.Request) {
		var p recordPost
		_ = json.NewDecoder(r.Body).Decode(&p)
		f.mu.Lock()
		if f.failFirst > 0 {
			f.failFirst--
			f.mu.Unlock()
			http.Error(w, "busy", http.StatusServiceUnavailable)
			return
		}
		f.states = append(f.states, p)
		end := f.end
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]bool{"end": end})
	})
	mux.HandleFunc("/api/v1/agent/record/s1/inputs", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.inputs++
		n := f.inputs
		f.mu.Unlock()
		if n == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{"end": false, "events": events})
			return
		}
		time.Sleep(50 * time.Millisecond)
		f.mu.Lock()
		ended := f.end
		f.mu.Unlock()
		if ended {
			_ = json.NewEncoder(w).Encode(map[string]any{"end": true, "events": []any{}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"end": false, "events": []any{}})
	})
	return mux
}

func TestARecordingRelaysPicturesStepsAndWhatThePersonDoes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for node is a shell script")
	}
	dir := t.TempDir()
	node := filepath.Join(dir, "node")
	if err := os.WriteFile(node, []byte(fakeNode), 0o755); err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(dir, "received.log")
	t.Setenv("NODE_BIN", node)
	t.Setenv("RECORD_LOG", log)
	tests := filepath.Join(dir, "tests")
	_ = os.MkdirAll(tests, 0o755)

	f := &fakeControl{}
	events := []json.RawMessage{
		json.RawMessage(`{"id":7,"t":"mouse","type":"down","x":10,"y":20,"button":"left","clicks":1}`),
		json.RawMessage(`{"id":8,"t":"type","text":"hello"}`),
	}
	srv := httptest.NewServer(f.handler(events))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.testsDir = tests

	done := make(chan struct{})
	go func() {
		a.runRecording(context.Background(), recordReq{ID: "s1", URL: "https://shop.example.com/", Width: 1280, Height: 720, Scripts: "// watcher", Runtime: "// the current runner"})
		close(done)
	}()

	waitFor(t, "the picture, the step, the page and a step result reach the control plane", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		var frame, step, choice, page, result bool
		for _, s := range f.states {
			frame = frame || s.Frame == "/9j/AAAA"
			step = step || len(s.AddSteps) == 1 && strings.Contains(string(s.AddSteps[0]), "Open the page")
			choice = choice || strings.Contains(string(s.Choice), "France")
			page = page || s.URL == "https://shop.example.com/" && s.Title == "Shop"
			result = result || len(s.Results) == 1 && strings.Contains(string(s.Results[0]), `"state":"ok"`)
		}
		return frame && step && choice && page && result
	})
	waitFor(t, "the browser is given the runner the control plane sent, not the agent's own copy", func() bool {
		b, _ := os.ReadFile(log)
		return strings.Contains(string(b), "RUNTIME=// the current runner")
	})
	waitFor(t, "what the person did reaches the browser, in order", func() bool {
		b, _ := os.ReadFile(log)
		s := string(b)
		i, j := strings.Index(s, `"type":"down"`), strings.Index(s, `"text":"hello"`)
		return i >= 0 && j > i
	})

	f.mu.Lock()
	f.end = true // the person finished
	f.mu.Unlock()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the recording did not end when the control plane said it was over")
	}
	b, _ := os.ReadFile(log)
	if !strings.Contains(string(b), `"t":"stop"`) {
		t.Errorf("the browser was not asked to close: %q", b)
	}
}

func TestARecordingThatCannotStartSaysWhy(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for node is a shell script")
	}
	dir := t.TempDir()
	node := filepath.Join(dir, "node")
	script := "#!/bin/sh\necho '{\"t\":\"error\",\"message\":\"The browser could not be started: no chrome\"}'\nexit 1\n"
	if err := os.WriteFile(node, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NODE_BIN", node)
	tests := filepath.Join(dir, "tests")
	_ = os.MkdirAll(tests, 0o755)

	f := &fakeControl{}
	srv := httptest.NewServer(f.handler(nil))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.testsDir = tests
	a.runRecording(context.Background(), recordReq{ID: "s1", URL: "https://shop.example.com/", Scripts: "x"})

	f.mu.Lock()
	defer f.mu.Unlock()
	var failed *recordPost
	for i := range f.states {
		if f.states[i].Status == "failed" {
			failed = &f.states[i]
		}
	}
	if failed == nil || !strings.Contains(failed.Error, "no chrome") {
		t.Fatalf("the control plane was not told why: %+v", f.states)
	}
}

func TestARecordingNeedsBrowserTestsOnTheAgent(t *testing.T) {
	f := &fakeControl{}
	srv := httptest.NewServer(f.handler(nil))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.testsDir = filepath.Join(t.TempDir(), "absent")
	a.runRecording(context.Background(), recordReq{ID: "s1", URL: "https://x.example.com/"})
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.states) != 1 || f.states[0].Status != "failed" || !strings.Contains(f.states[0].Error, "no browser tests") {
		t.Fatalf("got %+v", f.states)
	}
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if ok() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", what)
}

// A report the control plane refused (it was busy, the connection dropped) is sent again: the page address and the steps in it were being lost.
func TestARecordingResendsWhatTheControlPlaneRefused(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for node is a shell script")
	}
	dir := t.TempDir()
	node := filepath.Join(dir, "node")
	if err := os.WriteFile(node, []byte(fakeNode), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NODE_BIN", node)
	t.Setenv("RECORD_LOG", filepath.Join(dir, "received.log"))
	tests := filepath.Join(dir, "tests")
	_ = os.MkdirAll(tests, 0o755)

	f := &fakeControl{failFirst: 2}
	srv := httptest.NewServer(f.handler(nil))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.testsDir = tests
	done := make(chan struct{})
	go func() {
		a.runRecording(context.Background(), recordReq{ID: "s1", URL: "https://shop.example.com/", Width: 1280, Height: 720, Scripts: "// watcher", Runtime: "// runner"})
		close(done)
	}()
	waitFor(t, "the address, the title and the step arrive although the first reports were refused", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		var page, step bool
		for _, s := range f.states {
			page = page || s.URL == "https://shop.example.com/" && s.Title == "Shop"
			step = step || len(s.AddSteps) == 1 && strings.Contains(string(s.AddSteps[0]), "Open the page")
		}
		return page && step
	})
	f.mu.Lock()
	f.end = true
	f.mu.Unlock()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the recording did not end")
	}
}

// What a flush asks for (Finish, Add the steps recorded) is answered after the steps it flushed: the browser prints the step, then says it has finished, and the
// control plane is told both in that order, so it can never take the steps before the one that was being held.
const flushNode = `#!/bin/sh
echo '{"t":"ready"}'
while IFS= read -r line; do
  case "$line" in
    *'"t":"flush"'*)
      echo '{"t":"step","step":{"action":"fill","name":"Type into Email","value":"last@typed.example"}}'
      echo '{"t":"flushed","id":7}';;
    *'"t":"stop"'*) exit 0;;
  esac
done
`

func TestARecordingReportsTheStepsAFlushRecordedBeforeSayingItIsDone(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for node is a shell script")
	}
	dir := t.TempDir()
	node := filepath.Join(dir, "node")
	if err := os.WriteFile(node, []byte(flushNode), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NODE_BIN", node)
	tests := filepath.Join(dir, "tests")
	_ = os.MkdirAll(tests, 0o755)
	f := &fakeControl{}
	events := []json.RawMessage{json.RawMessage(`{"id":3,"t":"flush","n":7}`)}
	srv := httptest.NewServer(f.handler(events))
	defer srv.Close()
	a := newTestAgent(t, srv.URL)
	a.testsDir = tests
	done := make(chan struct{})
	go func() {
		a.runRecording(context.Background(), recordReq{ID: "s1", URL: "https://shop.example.com/", Width: 1280, Height: 720, Scripts: "// watcher", Runtime: "// runner"})
		close(done)
	}()
	waitFor(t, "the step and the acknowledgement arrive, the step first", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		var seen bool
		for _, s := range f.states {
			seen = seen || len(s.AddSteps) == 1 && strings.Contains(string(s.AddSteps[0]), "last@typed.example")
			if s.Flushed == 7 && !seen {
				t.Errorf("the acknowledgement was reported before the step it flushed: %+v", f.states)
			}
			if s.Flushed == 7 {
				return seen
			}
		}
		return false
	})
	f.mu.Lock()
	f.end = true
	f.mu.Unlock()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the recording did not end")
	}
}
