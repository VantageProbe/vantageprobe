package main

import (
	"bufio"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// A person recording a browser test from the VantageProbe page. The control plane hands over a session; this opens a browser (record.mjs, run by
// Node with the Playwright the tests already use), sends the control plane a picture of the page and the steps it records, and replays what
// the person does in the picture. Only calls out, like everything the agent does.

//go:embed record.mjs
var recordScript string

// recordReq is what the control plane tells the agent to open.
type recordReq struct {
	ID      string `json:"id"`
	URL     string `json:"url"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Scripts string `json:"scripts"` // the page watcher, shared with the Chrome extension
	Runtime string `json:"runtime"` // the step runner the editor tries steps with: the control plane's own, not the agent's older copy
	// How the browser reaches sites, from the team's browser settings or the recording's own: "direct" or a proxy URL, a PAC file, and hosts that
	// skip the proxy. All empty: the agent's own HTTP(S)_PROXY.
	Proxy       string `json:"proxy,omitempty"`
	ProxyPAC    string `json:"proxy_pac,omitempty"`
	ProxyBypass string `json:"proxy_bypass,omitempty"`
	// Sign-ins, with the passwords filled in from secrets: for a proxy that asks for one (the PAC file's or the agent's own), and for a site behind
	// a browser sign-in box (basic, digest or NTLM).
	ProxyAuth string `json:"proxy_auth,omitempty"`
	SiteAuth  string `json:"site_auth,omitempty"`
	// How the page sees the browser: language, time zone, colour scheme (light or dark) and user agent. Empty: the browser's own.
	Locale      string `json:"locale,omitempty"`
	Timezone    string `json:"timezone,omitempty"`
	ColorScheme string `json:"color_scheme,omitempty"`
	UserAgent   string `json:"user_agent,omitempty"`
}

const (
	recordMaxAge   = 20 * time.Minute
	recordFrameGap = 120 * time.Millisecond
)

// recordMsg is a line the browser process writes.
type recordMsg struct {
	T       string          `json:"t"`
	JPEG    string          `json:"jpeg"`
	Step    json.RawMessage `json:"step"`
	URL     string          `json:"url"`
	Title   string          `json:"title"`
	Message string          `json:"message"`
	Kind    string          `json:"kind"`
	Choice  json.RawMessage `json:"choice"`
	Result  json.RawMessage `json:"result"`
	ID      int64           `json:"id"`
}

type recordPost struct {
	Frame    string            `json:"frame,omitempty"`
	URL      string            `json:"url,omitempty"`
	Title    string            `json:"title,omitempty"`
	AddSteps []json.RawMessage `json:"add_steps,omitempty"`
	Status   string            `json:"status,omitempty"`
	Error    string            `json:"error,omitempty"`
	Choice   json.RawMessage   `json:"choice,omitempty"`  // a drop-down the person opened: its options and where it is
	Results  []json.RawMessage `json:"results,omitempty"` // how steps the editor asked to try went, and what targets found
	Notice   *recordNotice     `json:"notice,omitempty"`  // something the person should know about the page: a sign-in it went through, a password a proxy asked for
	Flushed  int64             `json:"flushed,omitempty"` // the newest flush the browser finished: every step recorded before it has been reported (in this post or an earlier one)
}

type recordNotice struct {
	Kind string `json:"kind"`
	Text string `json:"text"`
}

func (a *Agent) runRecording(ctx context.Context, r recordReq) {
	path := "/api/v1/agent/record/" + r.ID
	// ended: the session is over. delivered: the control plane took it, so what was sent can be forgotten; when it did not (a busy moment, a dropped
	// connection) it is sent again, because a step or the page address that is lost here is lost for good
	report := func(p recordPost) (ended, delivered bool) {
		// the picture goes on the channel when it is open (binary, no request per picture); a report that held only the
		// picture is then done
		if p.Frame != "" && a.ch.up() {
			if jpeg, err := base64.StdEncoding.DecodeString(p.Frame); err == nil && a.ch.sendFrame(frameKindRec, r.ID, jpeg) {
				p.Frame = ""
				if p.URL == "" && p.Title == "" && len(p.AddSteps) == 0 && p.Status == "" && p.Error == "" && p.Choice == nil && len(p.Results) == 0 && p.Notice == nil && p.Flushed == 0 {
					return false, true
				}
			}
		}
		var reply struct {
			End bool `json:"end"`
		}
		cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		answer, err := a.request(cctx, a.api, "POST", path+"/state", p, &reply)
		return answer.gone() || (err == nil && reply.End), err == nil && answer.code/100 == 2
	}
	failWith := func(msg string) {
		log.Printf("recording %s: %s", r.ID, msg)
		_, _ = report(recordPost{Status: "failed", Error: msg})
	}
	if !dirExists(a.testsDir) {
		failWith("This agent has no browser tests set up, so it cannot record.")
		return
	}
	// a recording takes a browser's worth of memory, like a browser check
	select {
	case a.browserSem <- struct{}{}:
		defer a.leave(laneBrowser)
	case <-time.After(60 * time.Second): // a browser check in progress is usually done within a minute
		failWith("This agent stayed busy with other browser tests for a minute. Pick another agent, or try again in a moment.")
		return
	case <-ctx.Done():
		return
	}

	dir, err := os.MkdirTemp("", "vantageprobe-record-")
	if err != nil {
		failWith(err.Error())
		return
	}
	defer os.RemoveAll(dir)
	scriptPath, watchPath := filepath.Join(dir, "record.mjs"), filepath.Join(dir, "watch.js")
	if err := os.WriteFile(scriptPath, []byte(recordScript), 0o600); err != nil {
		failWith(err.Error())
		return
	}
	if err := os.WriteFile(watchPath, []byte(r.Scripts), 0o600); err != nil {
		failWith(err.Error())
		return
	}
	// the runner is TypeScript that imports Playwright, so it sits where Playwright is found: next to the tests folder's modules
	runtimeDir := dir
	if r.Runtime != "" {
		rt := filepath.Join(dir, "vantageprobe-steps.ts")
		if err := os.WriteFile(rt, []byte(r.Runtime), 0o600); err == nil {
			if err := os.Symlink(filepath.Join(a.testsDir, "node_modules"), filepath.Join(dir, "node_modules")); err != nil {
				// no symlinks here (some Windows setups): keep it inside the tests folder instead, where the modules are found by walking up
				alt := filepath.Join(a.testsDir, ".vantageprobe-live-"+r.ID)
				if os.MkdirAll(alt, 0o700) == nil && os.WriteFile(filepath.Join(alt, "vantageprobe-steps.ts"), []byte(r.Runtime), 0o600) == nil {
					defer os.RemoveAll(alt)
					runtimeDir = alt
				}
			}
		}
	} else {
		runtimeDir = a.testsDir // an older control plane: the agent's own copy
	}
	if r.Width <= 0 {
		r.Width = 1280
	}
	if r.Height <= 0 {
		r.Height = 720
	}

	rctx, cancel := context.WithTimeout(ctx, recordMaxAge)
	defer cancel()
	node := getenv("NODE_BIN", "node")
	cmd, jailEnv, done, err := a.testCommand(node, []string{scriptPath, r.URL, itoa(int64(r.Width)), itoa(int64(r.Height)), watchPath}, "", dir)
	if err != nil {
		failWith(err.Error())
		return
	}
	defer done()
	cmd.Dir = a.testsDir
	cmd.Env = subprocessEnv("VANTAGEPROBE_TESTS_DIR="+a.testsDir, "VANTAGEPROBE_RUNTIME_DIR="+runtimeDir,
		"VANTAGEPROBE_PROXY="+r.Proxy, "VANTAGEPROBE_PROXY_PAC="+r.ProxyPAC, "VANTAGEPROBE_PROXY_BYPASS="+r.ProxyBypass,
		"VANTAGEPROBE_PROXY_AUTH="+r.ProxyAuth, "VANTAGEPROBE_SITE_AUTH="+r.SiteAuth,
		"VANTAGEPROBE_LOCALE="+r.Locale, "VANTAGEPROBE_TIMEZONE="+r.Timezone, "VANTAGEPROBE_COLOR_SCHEME="+r.ColorScheme, "VANTAGEPROBE_USER_AGENT="+r.UserAgent)
	cmd.Env = append(cmd.Env, jailEnv...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		failWith(err.Error())
		return
	}
	// Read the browser's output through a pipe that stays open until Wait returns: StdoutPipe is closed on exit and dropped the last line of a
	// browser that failed to start. WaitDelay stops a stray child from holding Wait open.
	stdout, stdoutW := io.Pipe()
	cmd.Stdout = stdoutW
	cmd.WaitDelay = 3 * time.Second
	var stderr strings.Builder
	cmd.Stderr = &limitWriter{w: &stderr, max: 4 << 10}
	if err := cmd.Start(); err != nil {
		failWith("The browser could not be started: " + err.Error())
		return
	}
	log.Printf("recording %s: browser started for %s", r.ID, r.URL)

	var (
		mu       sync.Mutex
		frame    string
		steps    []json.RawMessage
		pageURL  string
		title    string
		lastErr  string
		choice   json.RawMessage
		notice   *recordNotice
		results  []json.RawMessage
		flushed  int64
		stdinMu  sync.Mutex
		finished = make(chan struct{})
	)
	// what the browser says
	go func() {
		defer close(finished)
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 1<<20), 8<<20)
		for sc.Scan() {
			var m recordMsg
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			mu.Lock()
			switch m.T {
			case "frame":
				frame = m.JPEG
			case "step":
				steps = append(steps, m.Step)
			case "nav":
				pageURL = m.URL
				if m.Title != "" {
					title = m.Title
				}
			case "choice":
				choice = m.Choice
			case "result":
				results = append(results, m.Result)
			case "flushed":
				flushed = m.ID
			case "notice":
				notice = &recordNotice{Kind: m.Kind, Text: m.Message}
			case "error":
				lastErr = m.Message
			}
			mu.Unlock()
		}
	}()
	// what the control plane is told, a few times a second
	go func() {
		t := time.NewTicker(recordFrameGap)
		defer t.Stop()
		// send what has gathered; false when there was nothing, or the session is over
		send := func() (sent, over bool) {
			mu.Lock()
			p := recordPost{Frame: frame, URL: pageURL, Title: title, AddSteps: steps, Choice: choice, Results: results, Flushed: flushed, Notice: notice}
			frame, steps, pageURL, title, choice, results, flushed, notice = "", nil, "", "", nil, nil, 0, nil
			mu.Unlock()
			if p.Frame == "" && p.URL == "" && p.Title == "" && len(p.AddSteps) == 0 && p.Choice == nil && len(p.Results) == 0 && p.Flushed == 0 && p.Notice == nil {
				return false, false
			}
			ended, delivered := report(p)
			if ended {
				return true, true
			}
			if !delivered {
				// keep it for the next try, in front of what arrived meanwhile
				mu.Lock()
				if frame == "" {
					frame = p.Frame
				}
				steps = append(p.AddSteps, steps...)
				if pageURL == "" {
					pageURL = p.URL
				}
				if title == "" {
					title = p.Title
				}
				if choice == nil {
					choice = p.Choice
				}
				if notice == nil {
					notice = p.Notice
				}
				results = append(p.Results, results...)
				if p.Flushed > flushed {
					flushed = p.Flushed
				}
				mu.Unlock()
			}
			return true, false
		}
		for {
			select {
			case <-rctx.Done():
				return
			case <-finished:
				// the browser has gone: what it said last (a step flushed as it closed) is still reported, a few tries if the control plane is busy
				for i := 0; i < 5; i++ {
					sent, over := send()
					if over {
						cancel()
						return
					}
					mu.Lock()
					more := len(steps) > 0 || flushed != 0
					mu.Unlock()
					if !sent || !more {
						return
					}
					time.Sleep(200 * time.Millisecond)
				}
				return
			case <-t.C:
				if _, over := send(); over {
					cancel()
					return
				}
			}
		}
	}()
	// what the person does: wait for it, and pass it on in order
	go func() {
		after := int64(0)
		for rctx.Err() == nil {
			var reply struct {
				End    bool              `json:"end"`
				Events []json.RawMessage `json:"events"`
			}
			cctx, c := context.WithTimeout(rctx, 25*time.Second)
			answer, err := a.request(cctx, a.poll, "GET", fmt.Sprintf("%s/inputs?after=%d&wait=10", path, after), nil, &reply)
			c()
			if answer.gone() || (err == nil && reply.End) {
				cancel()
				return
			}
			if err != nil || answer.code != http.StatusOK {
				if !sleepCtx(rctx, time.Second) {
					return
				}
				continue
			}
			for _, e := range reply.Events {
				var id struct {
					ID int64 `json:"id"`
				}
				_ = json.Unmarshal(e, &id)
				if id.ID > after {
					after = id.ID
				}
				stdinMu.Lock()
				_, werr := stdin.Write(append(e, '\n'))
				stdinMu.Unlock()
				if werr != nil {
					return
				}
			}
		}
	}()

	// the browser leaves when asked to, when it fails, or when the session ends (asked politely first, so it closes the page it opened)
	exited := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		_ = stdoutW.Close() // everything the browser printed has been delivered: the reader sees the end
		exited <- err
	}()
	select {
	case <-rctx.Done():
		stdinMu.Lock()
		_, _ = stdin.Write([]byte("{\"t\":\"stop\"}\n"))
		stdinMu.Unlock()
		select {
		case werr := <-exited:
			_ = werr // the exit status of a recorder that was asked to stop is not an error
		case <-time.After(4 * time.Second):
			_ = cmd.Process.Kill()
			<-exited //nolint:errcheck // the exit status of a recorder that was killed is not an error
		}
	case err := <-exited:
		<-finished
		mu.Lock()
		msg := lastErr
		mu.Unlock()
		if msg == "" && err != nil {
			msg = "The browser stopped: " + firstOutputLine(stderr.String(), err.Error())
		}
		if msg != "" {
			failWith(msg)
			return
		}
	}
	report(recordPost{}) // a last look, so a final step reaches the page
	log.Printf("recording %s: ended", r.ID)
}

func firstOutputLine(s, fallback string) string {
	for _, l := range strings.Split(s, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			return l
		}
	}
	return fallback
}

// limitWriter keeps the first max bytes written to it and drops the rest.
type limitWriter struct {
	w   *strings.Builder
	max int
}

func (l *limitWriter) Write(p []byte) (int, error) {
	if room := l.max - l.w.Len(); room > 0 {
		if len(p) > room {
			l.w.Write(p[:room])
		} else {
			l.w.Write(p)
		}
	}
	return len(p), nil
}
