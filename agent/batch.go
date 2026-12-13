package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"sync/atomic"
	"time"
)

// Result batching and compression.
//
// A busy agent finishes many checks a second. Posting each result in its own request costs a round
// trip, a TLS record and a database
// transaction per result; here finished results are collected for a moment and sent together, and
// large bodies are compressed.
// Both are used only when the control plane says it understands them (the heartbeat reply lists its
// features), so a new agent works
// with an old control plane and an old agent with a new one. A result that carries evidence (a
// browser failure) is never batched:
// it is posted alone, followed by its upload, as before.

const (
	batchMax    = 50                     // most results in one request
	batchWait   = 250 * time.Millisecond // how long a result waits for company
	gzipMinSize = 4 << 10                // bodies smaller than this are not worth compressing
)

type features struct{ gzip, batch, channel atomic.Bool }

func (f *features) set(list []string) {
	var g, b, c bool
	for _, x := range list {
		switch x {
		case "gzip":
			g = true
		case "batch":
			b = true
		case "channel":
			c = true
		}
	}
	f.gzip.Store(g)
	f.batch.Store(b)
	f.channel.Store(c)
}

type pendingResult struct {
	res  Result
	done chan bool // true: the control plane has it (or will never want it); false: keep it and retry later
}

// submitBatched hands a result to the batch loop and waits for the answer. False means "not
// delivered": the caller spools it.
func (a *Agent) submitBatched(ctx context.Context, res Result) bool {
	p := pendingResult{res: res, done: make(chan bool, 1)}
	select {
	case a.batchIn <- p:
	case <-ctx.Done():
		return false
	}
	select {
	case ok := <-p.done:
		return ok
	case <-ctx.Done():
		return false
	}
}

// batchLoop collects results for up to batchWait (or batchMax of them) and sends them in one
// request.
func (a *Agent) batchLoop(ctx context.Context) {
	for {
		var first pendingResult
		select {
		case first = <-a.batchIn:
		case <-ctx.Done():
			return
		}
		items := []pendingResult{first}
		timer := time.NewTimer(batchWait)
	collect:
		for len(items) < batchMax {
			select {
			case p := <-a.batchIn:
				items = append(items, p)
			case <-timer.C:
				break collect
			case <-ctx.Done():
				break collect
			}
		}
		timer.Stop()
		a.sendBatch(ctx, items)
	}
}

func (a *Agent) sendBatch(ctx context.Context, items []pendingResult) {
	results := make([]Result, len(items))
	for i, p := range items {
		results[i] = p.res
	}
	var resp struct {
		Results []struct {
			JobID  int64  `json:"job_id"`
			Status string `json:"status"`
		} `json:"results"`
	}
	code, err := a.call(ctx, a.api, "POST", "/api/v1/agent/results/batch", map[string]any{"results": results}, &resp)
	if err != nil || code != 200 || len(resp.Results) != len(items) {
		// The whole request failed (or the answer does not line up): every result is kept and tried
		// again from the spool.
		for _, p := range items {
			p.done <- false
		}
		return
	}
	for i, p := range items {
		switch resp.Results[i].Status {
		case "ok", "invalid": // invalid: the job is not open any more or the result is malformed; resending cannot help
			p.done <- true
		default:
			p.done <- false
		}
	}
}

// gzipBody compresses b when the control plane accepts it and it is large enough to matter.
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
