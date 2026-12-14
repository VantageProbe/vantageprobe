package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// The channel is one connection this agent keeps open to the control plane (outbound, on the same HTTPS address as
// everything else) and uses both ways:
//
//   - The control plane says the moment something concerns this agent: a run a person started was cancelled, someone
//     opened the page of a run in progress, the team's tests or certificates changed. Each message is only a hint to
//     look now; the agent then asks the usual HTTP endpoint, so nothing depends on a hint arriving.
//   - The agent sends what a person is watching as it happens: pictures of a recording or a live run (binary, without
//     base64 and without a request per picture) and the steps of a live run.
//
// Without the channel (an older control plane, a proxy that refuses WebSocket, AGENT_CHANNEL=off) everything works as
// before over HTTP, only with the agent asking more often. While the channel is open the agent asks rarely, as a
// safety net.

const (
	channelPath = "/api/v1/agent/channel"
	// how often a run still asks over HTTP while the channel is open (the safety net)
	channelSafetyAsk = 10 * time.Second
	// longest wait between attempts to open the channel
	channelMaxBackoff = 5 * time.Minute
)

const (
	frameKindJob byte = 1
	frameKindRec byte = 2
)

type agentChannel struct {
	conn atomic.Pointer[wsClient]

	mu    sync.Mutex
	kicks map[string]chan struct{} // "cancel:<job>", "watch:<job>" -> a run waiting for that hint
	trust chan struct{}            // the certificate sync loop looks now
	tests func()                   // the tests sync looks now
}

func newAgentChannel() *agentChannel {
	return &agentChannel{kicks: map[string]chan struct{}{}, trust: make(chan struct{}, 1)}
}

// up reports whether the channel is open now.
func (c *agentChannel) up() bool { return c != nil && c.conn.Load() != nil }

// listen registers a run's interest in a hint ("cancel" or "watch" for a job). The returned channel receives when the
// hint arrives; call the returned function when done.
func (c *agentChannel) listen(kind string, job int64) (<-chan struct{}, func()) {
	if c == nil {
		return nil, func() {}
	}
	key := kind + ":" + itoa(job)
	ch := make(chan struct{}, 1)
	c.mu.Lock()
	c.kicks[key] = ch
	c.mu.Unlock()
	return ch, func() {
		c.mu.Lock()
		if c.kicks[key] == ch {
			delete(c.kicks, key)
		}
		c.mu.Unlock()
	}
}

func poke(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// hint is what one message from the control plane says.
type channelHint struct {
	T   string `json:"t"`
	Job int64  `json:"job"`
}

func (c *agentChannel) handle(h channelHint) {
	switch h.T {
	case "cancel", "watch":
		c.mu.Lock()
		ch := c.kicks[h.T+":"+itoa(h.Job)]
		c.mu.Unlock()
		if ch != nil {
			poke(ch)
		}
	case "trust":
		poke(c.trust)
	case "tests":
		if c.tests != nil {
			go c.tests()
		}
	}
}

// sendFrame sends a picture of a live run (kind frameKindJob, id the job) or a recording (frameKindRec, id the
// session). False when the channel is not open or the send failed: the caller sends it over HTTP instead.
func (c *agentChannel) sendFrame(kind byte, id string, jpeg []byte) bool {
	conn := c.connNow()
	if conn == nil || len(id) > 255 || len(jpeg) < 4 {
		return false
	}
	msg := make([]byte, 0, 2+len(id)+len(jpeg))
	msg = append(msg, kind, byte(len(id)))
	msg = append(msg, id...)
	msg = append(msg, jpeg...)
	return conn.write(wsBinary, msg) == nil
}

// sendSteps sends the steps of a live run so far. False when they were not sent.
func (c *agentChannel) sendSteps(job int64, steps json.RawMessage) bool {
	conn := c.connNow()
	if conn == nil {
		return false
	}
	b, err := json.Marshal(struct {
		T     string          `json:"t"`
		Job   int64           `json:"job"`
		Steps json.RawMessage `json:"steps"`
	}{"live", job, steps})
	if err != nil {
		return false
	}
	return conn.write(wsText, b) == nil
}

func (c *agentChannel) connNow() *wsClient {
	if c == nil {
		return nil
	}
	return c.conn.Load()
}

// channelClient is an HTTP client for opening the channel: the agent's own proxy and certificate settings, but HTTP/1.1
// only, since a WebSocket is opened with an HTTP/1.1 upgrade and a server offered HTTP/2 would refuse it.
func channelClient() *http.Client {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return &http.Client{}
	}
	t := base.Clone()
	t.ForceAttemptHTTP2 = false
	t.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	if t.TLSClientConfig != nil {
		t.TLSClientConfig = t.TLSClientConfig.Clone()
		t.TLSClientConfig.NextProtos = []string{"http/1.1"}
	}
	return &http.Client{Transport: t}
}

// channelLoop keeps the channel open while the control plane offers it. It waits for the first heartbeat to say so,
// then connects, and reconnects after a drop with a growing pause, so a proxy that refuses WebSocket costs one attempt
// every few minutes and a log line the first time.
func (a *Agent) channelLoop(ctx context.Context) {
	if os.Getenv("AGENT_CHANNEL") == "off" || a.ch == nil {
		return
	}
	backoff, said := 2*time.Second, false
	for ctx.Err() == nil {
		if !a.feat.channel.Load() {
			if !sleepCtx(ctx, 5*time.Second) {
				return
			}
			continue
		}
		start := time.Now()
		err := a.channelOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) > time.Minute {
			backoff, said = 2*time.Second, false // it was working: try again soon
		}
		if !said {
			log.Printf("channel: %v; using HTTP only, trying again in %s", err, backoff)
			said = true
		}
		if !sleepCtx(ctx, backoff) {
			return
		}
		if backoff *= 2; backoff > channelMaxBackoff {
			backoff = channelMaxBackoff
		}
	}
}

// channelOnce opens the channel, serves it until it drops, and says why it ended.
func (a *Agent) channelOnce(ctx context.Context) error {
	cctx, stop := context.WithCancel(ctx)
	defer stop()
	conn, err := dialChannel(cctx, a.controlURL, a.token)
	if err != nil {
		return err
	}
	a.ch.conn.Store(conn)
	log.Printf("channel: open")
	defer func() {
		a.ch.conn.Store(nil)
		_ = conn.close()
	}()
	// look at once for anything a hint might have said while it was closed
	poke(a.ch.trust)
	if a.ch.tests != nil {
		go a.ch.tests()
	}
	// the control plane pings every 25 seconds: a connection that has been silent much longer than that (a laptop that
	// slept, a proxy that forgot it) is closed and replaced
	go func() {
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-cctx.Done():
				_ = conn.close() // unblocks the read below when the agent stops
				return
			case <-t.C:
				if time.Since(time.Unix(0, conn.lastRead.Load())) > channelSilence {
					_ = conn.close()
					return
				}
			}
		}
	}()
	for {
		data, op, err := conn.read()
		if err != nil {
			if ctx.Err() != nil {
				_ = conn.write(wsClose, []byte{0x03, 0xe8}) // 1000: normal closure
			}
			return fmt.Errorf("closed (%v)", err)
		}
		if op != wsText {
			continue
		}
		var h channelHint
		if json.Unmarshal(data, &h) == nil {
			a.ch.handle(h)
		}
	}
}

// WebSocket opcodes (RFC 6455, section 5.2).
const (
	wsText   byte = 0x1
	wsBinary byte = 0x2
	wsClose  byte = 0x8
)

// how long the channel may stay silent before it is taken for dead (the control plane pings every 25 seconds)
const channelSilence = 75 * time.Second

// wsClient is the agent's end of the channel: the WebSocket framing of the WebSocket check (wsWrite, wsRead) over a
// connection opened by net/http, so the agent's proxy (HTTPS_PROXY, with CONNECT) and certificate settings apply.
type wsClient struct {
	rwc      io.ReadWriteCloser
	br       *bufio.Reader
	mu       sync.Mutex // one writer at a time (pictures, steps and the answers to pings)
	lastRead atomic.Int64
}

// countingReader notes when bytes last arrived, pings included, which wsRead answers without returning.
type countingReader struct {
	r    io.Reader
	last *atomic.Int64
}

func (c countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if n > 0 {
		c.last.Store(time.Now().UnixNano())
	}
	return n, err
}

// lockedWriter lets wsRead answer a ping without interleaving with a message being written.
type lockedWriter struct{ c *wsClient }

func (l lockedWriter) Write(p []byte) (int, error) {
	l.c.mu.Lock()
	defer l.c.mu.Unlock()
	return l.c.rwc.Write(p)
}

func (c *wsClient) write(op byte, p []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	// a write that cannot finish (the other end stopped reading) closes the connection instead of hanging the run
	t := time.AfterFunc(10*time.Second, func() { _ = c.rwc.Close() })
	defer t.Stop()
	return wsWrite(c.rwc, op, p)
}

func (c *wsClient) read() ([]byte, byte, error) { return wsRead(c.br, lockedWriter{c}) }

func (c *wsClient) close() error { return c.rwc.Close() }

// dialChannel opens the channel: an HTTP/1.1 upgrade request with the agent's token, answered by 101 Switching
// Protocols and the right Sec-WebSocket-Accept.
func dialChannel(ctx context.Context, controlURL, token string) (*wsClient, error) {
	u := strings.TrimRight(controlURL, "/") + channelPath
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	key := base64.StdEncoding.EncodeToString(raw)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", key)
	// the request's context lives as long as the connection; only the wait for the answer is limited
	type answer struct {
		resp *http.Response
		err  error
	}
	got := make(chan answer, 1)
	go func() {
		resp, err := channelClient().Do(req) //nolint:bodyclose // handed over on got: closed below, or by closeLate when nobody waits any more
		got <- answer{resp, err}
	}()
	// an answer that comes after we stopped waiting is closed, so its connection is not left open
	closeLate := func() {
		go func() {
			if r := <-got; r.resp != nil {
				_ = r.resp.Body.Close()
			}
		}()
	}
	var resp *http.Response
	select {
	case r := <-got:
		if r.err != nil {
			return nil, r.err
		}
		resp = r.resp
	case <-time.After(20 * time.Second):
		closeLate()
		return nil, errors.New("no answer within 20 seconds")
	case <-ctx.Done():
		closeLate()
		return nil, ctx.Err()
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("the control plane answered HTTP %d instead of opening it (a proxy that does not pass WebSocket?)", resp.StatusCode)
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	if resp.Header.Get("Sec-WebSocket-Accept") != base64.StdEncoding.EncodeToString(sum[:]) {
		_ = resp.Body.Close()
		return nil, errors.New("the answer is not a WebSocket (wrong Sec-WebSocket-Accept)")
	}
	rwc, ok := resp.Body.(io.ReadWriteCloser)
	if !ok {
		_ = resp.Body.Close()
		return nil, errors.New("the connection cannot be written to after the upgrade")
	}
	c := &wsClient{rwc: rwc}
	c.lastRead.Store(time.Now().UnixNano())
	c.br = bufio.NewReader(countingReader{rwc, &c.lastRead})
	return c, nil
}
