package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// How the agent talks to the control plane.

// features is what the control plane understands, as its answer to each heartbeat says.
type features struct {
	gzip, channel atomic.Bool
	additions     atomic.Bool // the network path of a run may follow its result
	older         atomic.Bool // it hands out one job at a time. (Taken for a newer one until it says otherwise)
}

func (f *features) set(list []string) {
	f.gzip.Store(slices.Contains(list, "gzip"))
	f.channel.Store(slices.Contains(list, "channel"))
	f.additions.Store(slices.Contains(list, "additions"))
	f.older.Store(!slices.Contains(list, "lanes"))
}

const gzipMinSize = 4 << 10 // bodies smaller than this are not worth compressing

// gzipBody compresses b when it is large enough to matter.
func gzipBody(b []byte) ([]byte, bool) {
	if len(b) < gzipMinSize {
		return b, false
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(b); err != nil || zw.Close() != nil {
		return b, false
	}
	if buf.Len() >= len(b) {
		return b, false
	}
	return buf.Bytes(), true
}

// cpAnswer is how the control plane answered a request.
type cpAnswer struct {
	code       int
	problem    string          // what it says is wrong, when it says so. (A proxy in front of it does not say it this way)
	retryAfter time.Duration   // how long it asks to be left alone, when it is too busy
	again      <-chan struct{} // it was not reached, or its answer got lost: closed when it is reached again
}

const noSuchRoute = "Not Found" // the problem of an address the control plane does not know, because it is older. (Other 404s say what is missing)

func (r cpAnswer) String() string {
	if r.problem == "" {
		return fmt.Sprintf("HTTP %d", r.code)
	}
	return fmt.Sprintf("%s (HTTP %d)", r.problem, r.code)
}

// gone is whether the control plane itself says that something does not exist, or no longer. (A proxy says 404 while there is nothing behind it)
func (r cpAnswer) gone() bool { return r.code == http.StatusNotFound && r.problem != "" }

// readAnswer reads what an answer says apart from what was asked for.
func readAnswer(resp *http.Response) cpAnswer {
	r := cpAnswer{code: resp.StatusCode}
	if r.code >= 400 {
		var says struct {
			Error string `json:"error"`
		}
		if json.NewDecoder(io.LimitReader(resp.Body, 4<<10)).Decode(&says) == nil {
			r.problem = trunc(says.Error, 200)
		}
		if n, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && n > 0 {
			r.retryAfter = time.Duration(min(n, 120)) * time.Second
		}
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return r
}

// call performs an authenticated JSON request. It returns the HTTP status.
func (a *Agent) call(ctx context.Context, c *http.Client, method, path string, in, out any) (int, error) {
	r, err := a.request(ctx, c, method, path, in, out)
	return r.code, err
}

// request performs an authenticated JSON request, with these headers (names and values in turn) besides its own. A 200 answer is read into out.
func (a *Agent) request(ctx context.Context, c *http.Client, method, path string, in, out any, headers ...string) (cpAnswer, error) {
	var body io.Reader
	gzipped := false
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return cpAnswer{}, err
		}
		if a.feat.gzip.Load() {
			if z, ok := gzipBody(b); ok {
				b, gzipped = z, true
			}
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.controlURL+path, body)
	if err != nil {
		return cpAnswer{}, err
	}
	for pair := range slices.Chunk(headers, 2) {
		req.Header.Set(pair[0], pair[1])
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")
	if gzipped {
		req.Header.Set("Content-Encoding", "gzip")
	}
	// Whoever gave up on the answer did not find out whether the control plane can be reached
	lost := func(r cpAnswer, err error) (cpAnswer, error) {
		if ctx.Err() == nil || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			r.again = a.link.lost(err.Error())
		}
		return r, err
	}
	sent := time.Now()
	resp, err := c.Do(req)
	if err != nil {
		return lost(cpAnswer{}, err)
	}
	defer resp.Body.Close()
	a.skew.observeHeader(sent, time.Now(), resp.Header)
	if out != nil && resp.StatusCode == http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return lost(cpAnswer{code: resp.StatusCode}, fmt.Errorf("its answer broke off, or is not one of a control plane: %w", err))
		}
		a.link.reached()
		return cpAnswer{code: resp.StatusCode}, nil
	}
	r := readAnswer(resp)
	if r.code >= 400 && r.problem == "" { // something in between answers for it
		r.again = a.link.lost("something in front of it answers " + r.String())
	} else {
		a.link.reached()
	}
	return r, nil
}

// link knows whether the control plane can be reached. Every request says how it went (see Agent.request), so whoever could not reach it and
// waits before trying again hears of it the moment anybody else does.
type link struct {
	mu   sync.Mutex
	back chan struct{} // closed when it is reached again; nil while it is
	ever bool          // it has been reached since the agent started
	log  trouble
}

// lost notes that a request did not reach the control plane, or its answer did not arrive. What it returns is closed when one does again.
func (l *link) lost(why string) <-chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.back == nil {
		l.back = make(chan struct{})
	}
	if !l.ever {
		l.log.atOnce() // somebody who has just started it is looking at the log
	}
	l.log.is("the control plane cannot be reached: %s. Trying again until it can", why)
	return l.back
}

// lostNow is what lost returned, while the control plane cannot be reached, and nil while it can.
func (l *link) lostNow() <-chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.back
}

// reached notes that the control plane has answered.
func (l *link) reached() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.back != nil {
		close(l.back)
		l.back = nil
	}
	l.ever = true
	l.log.over("the control plane can be reached again")
}

// sleepUnless is sleepCtx, cut short when again is closed: then it returns within a second, but not at once, since many agents may have lost
// the control plane together.
func sleepUnless(ctx context.Context, d time.Duration, again <-chan struct{}) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	case <-again:
		return sleepCtx(ctx, min(d, rand.N(time.Second)))
	}
}

const (
	minBackoff = 250 * time.Millisecond // the first pause before something that failed is tried again. Most failures are over by then
	maxBackoff = 30 * time.Second       // and the longest
)

// backoff is how long to wait after a failure when the last wait was d. The caller gives it some jitter.
func backoff(d time.Duration) time.Duration {
	return min(maxBackoff, max(minBackoff, 2*d))
}

// pace is how something that fails is tried again: later and later.
type pace struct {
	pause time.Duration // the last wait; 0 when it did not fail
	until time.Time     // when that is over
}

// slower makes the next wait twice as long as the last, between these two, and no shorter than the control plane asked for.
func (p *pace) slower(least, most, asked time.Duration) {
	p.pause = min(most, max(least, 2*p.pause))
	p.until = time.Now().Add(max(jitter(p.pause), noSooner(asked)))
}

// jitter is d give or take a half, so that agents that lost the control plane at the same moment do not all come back at the same moment.
func jitter(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	return d/2 + rand.N(d)
}

// noSooner is d and up to half as much again, for a wait the control plane has asked for.
func noSooner(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	return d + rand.N(d/2+1)
}

const (
	sayAfter = 5 * time.Second  // trouble that is over sooner is not worth a line
	sayAgain = 10 * time.Minute // and longer trouble is worth one this often
)

// trouble keeps the log readable while something does not work: a line once that has gone on for a moment, one every ten minutes, and one
// when it is over.
type trouble struct {
	mu    sync.Mutex
	since time.Time // when it began; zero while all is well
	said  time.Time // when the log last heard of it
	now   bool      // the first line does not wait
}

func (t *trouble) atOnce() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.now = true
}

// is notes that it does not work. The text goes to the log when it is time for a line.
func (t *trouble) is(format string, args ...any) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	if t.since.IsZero() {
		t.since = now
	}
	lasted := now.Sub(t.since)
	switch {
	case t.said.IsZero() && (t.now || lasted >= sayAfter):
		log.Printf(format, args...)
	case !t.said.IsZero() && now.Sub(t.said) >= sayAgain:
		log.Printf("%s (for %s now)", fmt.Sprintf(format, args...), lasted.Round(time.Second))
	default:
		return
	}
	t.said = now
}

// over notes that it works. The text goes to the log if the trouble did.
func (t *trouble) over(format string, args ...any) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.said.IsZero() {
		log.Printf("%s, after %s", fmt.Sprintf(format, args...), time.Since(t.since).Round(time.Second))
	}
	t.since, t.said, t.now = time.Time{}, time.Time{}, false
}
