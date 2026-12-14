package main

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeChannel is a control plane end of the channel: it checks the upgrade, then lets the test send hints and read
// what the agent sends. Its frames are unmasked, as a server's are.
type fakeChannel struct {
	t        *testing.T
	mu       sync.Mutex
	conn     net.Conn
	br       *bufio.Reader
	gotAuth  string
	upgrades int
	refuse   int // answer with this status instead of 101
}

func (f *fakeChannel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != channelPath {
		http.NotFound(w, r)
		return
	}
	if f.refuse != 0 {
		w.WriteHeader(f.refuse)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || r.Header.Get("Sec-WebSocket-Version") != "13" {
		http.Error(w, "not a websocket upgrade", http.StatusBadRequest)
		return
	}
	sum := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + wsGUID))
	conn, rw, err := w.(http.Hijacker).Hijack()
	if err != nil {
		f.t.Errorf("hijack: %v", err)
		return
	}
	_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
		base64.StdEncoding.EncodeToString(sum[:]) + "\r\n\r\n")
	_ = rw.Flush()
	f.mu.Lock()
	f.conn, f.br, f.gotAuth = conn, rw.Reader, r.Header.Get("Authorization")
	f.upgrades++
	f.mu.Unlock()
}

// send writes one unmasked text frame (a server's frames are not masked).
func (f *fakeChannel) send(text string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	hdr := []byte{0x81, byte(len(text))}
	if _, err := f.conn.Write(append(hdr, text...)); err != nil {
		f.t.Errorf("send: %v", err)
	}
}

// next reads the agent's next data message.
func (f *fakeChannel) next() ([]byte, byte, error) {
	f.mu.Lock()
	br, c := f.br, f.conn
	f.mu.Unlock()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	return wsRead(br, io.Discard)
}

func (f *fakeChannel) connected() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.conn != nil
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func channelAgent(url string) *Agent {
	a := &Agent{controlURL: url, token: "syn_test", ch: newAgentChannel()}
	a.feat.channel.Store(true)
	return a
}

func TestChannelCarriesHintsAndPictures(t *testing.T) {
	f := &fakeChannel{t: t}
	srv := httptest.NewServer(f)
	defer srv.Close()
	a := channelAgent(srv.URL)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.channelLoop(ctx)
	waitUntil(t, "the channel to open", func() bool { return a.ch.up() && f.connected() })
	if f.gotAuth != "Bearer syn_test" {
		t.Fatalf("the agent's token was not sent: %q", f.gotAuth)
	}

	// a cancel hint reaches the run that listens for it, and no other
	mine, stopMine := a.ch.listen("cancel", 7)
	defer stopMine()
	other, stopOther := a.ch.listen("cancel", 8)
	defer stopOther()
	f.send(`{"t":"cancel","job":7}`)
	select {
	case <-mine:
	case <-time.After(3 * time.Second):
		t.Fatal("the cancel hint did not arrive")
	}
	select {
	case <-other:
		t.Fatal("a hint for job 7 woke job 8")
	case <-time.After(100 * time.Millisecond):
	}

	// trust: the certificate loop is told to look
	f.send(`{"t":"trust"}`)
	waitUntil(t, "the trust kick", func() bool { return len(a.ch.trust) == 1 })

	// a picture goes as one binary message: kind, id length, id, JPEG
	jpeg := []byte{0xff, 0xd8, 0xff, 0xe0, 1, 2, 3}
	if !a.ch.sendFrame(frameKindJob, "42", jpeg) {
		t.Fatal("the picture was not sent")
	}
	msg, op, err := f.next()
	if err != nil || op != wsBinary {
		t.Fatalf("read picture: op %d, %v", op, err)
	}
	want := append([]byte{frameKindJob, 2, '4', '2'}, jpeg...)
	if string(msg) != string(want) {
		t.Fatalf("picture message = %v, want %v", msg, want)
	}

	// steps go as JSON text
	if !a.ch.sendSteps(42, []byte(`[{"step":"Open","state":"running"}]`)) {
		t.Fatal("the steps were not sent")
	}
	msg, op, err = f.next()
	if err != nil || op != wsText || string(msg) != `{"t":"live","job":42,"steps":[{"step":"Open","state":"running"}]}` {
		t.Fatalf("steps message = %q (op %d, %v)", msg, op, err)
	}

	// when the control plane goes, the channel is down and sending says so, so the caller uses HTTP
	f.mu.Lock()
	_ = f.conn.Close()
	f.mu.Unlock()
	waitUntil(t, "the channel to notice the drop", func() bool { return !a.ch.up() })
	if a.ch.sendFrame(frameKindJob, "42", jpeg) {
		t.Fatal("a picture was reported sent on a closed channel")
	}
}

func TestChannelOverTLSStaysOnHTTP1(t *testing.T) {
	f := &fakeChannel{t: t}
	srv := httptest.NewUnstartedServer(f)
	srv.EnableHTTP2 = true // a server that offers HTTP/2 must still be asked for the upgrade over HTTP/1.1
	srv.StartTLS()
	defer srv.Close()
	saved := http.DefaultTransport
	http.DefaultTransport = srv.Client().Transport // the agent's own trust settings live on the default transport
	defer func() { http.DefaultTransport = saved }()
	c, err := dialChannel(context.Background(), srv.URL, "syn_test")
	if err != nil {
		t.Fatalf("dial over TLS: %v", err)
	}
	defer c.close()
	waitUntil(t, "the upgrade", f.connected)
}

func TestChannelRefusedSaysWhy(t *testing.T) {
	f := &fakeChannel{t: t, refuse: http.StatusUnauthorized}
	srv := httptest.NewServer(f)
	defer srv.Close()
	_, err := dialChannel(context.Background(), srv.URL, "syn_test")
	if err == nil || !strings.Contains(err.Error(), "HTTP 401") {
		t.Fatalf("err = %v, want one naming HTTP 401", err)
	}
	// a server that is not a WebSocket server at all
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "hello") }))
	defer plain.Close()
	if _, err := dialChannel(context.Background(), plain.URL, "syn_test"); err == nil {
		t.Fatal("a plain HTTP answer was taken for a channel")
	}
}

func TestChannelNotOfferedMeansHTTPOnly(t *testing.T) {
	f := &fakeChannel{t: t}
	srv := httptest.NewServer(f)
	defer srv.Close()
	a := channelAgent(srv.URL)
	a.feat.channel.Store(false) // an older control plane: its heartbeat does not offer the channel
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	a.channelLoop(ctx)
	if f.upgrades != 0 || a.ch.up() {
		t.Fatal("the agent opened a channel the control plane did not offer")
	}
	// and without a channel every send says no, so the HTTP path is taken
	var nilCh *agentChannel
	if nilCh.up() || nilCh.sendFrame(frameKindRec, "x", []byte{0xff, 0xd8, 0, 0}) || nilCh.sendSteps(1, []byte(`[]`)) {
		t.Fatal("a missing channel claimed to send")
	}
	kick, stop := nilCh.listen("cancel", 1)
	stop()
	if kick != nil {
		t.Fatal("a missing channel handed out a hint channel")
	}
}

func TestWatchCancelAsksRarelyWhileTheChannelIsOpenAndAtOnceOnAHint(t *testing.T) {
	var mu sync.Mutex
	asks := 0
	cancelled := false
	mux := http.NewServeMux()
	f := &fakeChannel{t: t}
	mux.Handle(channelPath, f)
	mux.HandleFunc("/api/v1/agent/jobs/9/cancelled", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		asks++
		_, _ = io.WriteString(w, map[bool]string{true: `{"cancelled":true}`, false: `{"cancelled":false}`}[cancelled])
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	a := channelAgent(srv.URL)
	a.api = srv.Client()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go a.channelLoop(ctx)
	waitUntil(t, "the channel to open", func() bool { return a.ch.up() && f.connected() })

	stopped := make(chan struct{})
	stop := a.watchCancel(ctx, 9, func() { close(stopped) })
	defer stop()
	time.Sleep(2500 * time.Millisecond)
	mu.Lock()
	early := asks
	cancelled = true
	mu.Unlock()
	if early > 1 {
		t.Fatalf("asked %d times in 2.5 s with the channel open; once a second is the fallback, not the rule", early)
	}
	f.send(`{"t":"cancel","job":9}`)
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("the cancel hint did not stop the run promptly")
	}
}
