package main

import (
	"context"
	"net"
	"sync"
	"testing"
	"time"
)

// lossyPath sits between a client and a responder and drops every nth packet each way, so the loss
// in each direction is known.
func lossyPath(t *testing.T, responder string, dropForwardEvery, dropReturnEvery int) string {
	t.Helper()
	front, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	back, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ra, _ := net.ResolveUDPAddr("udp", responder)
	var mu sync.Mutex
	var client net.Addr
	var fwd, ret int
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := front.ReadFrom(buf)
			if err != nil {
				return
			}
			mu.Lock()
			client = from
			fwd++
			drop := dropForwardEvery > 0 && fwd%dropForwardEvery == 0
			mu.Unlock()
			if !drop {
				back.WriteTo(buf[:n], ra)
			}
		}
	}()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, _, err := back.ReadFrom(buf)
			if err != nil {
				return
			}
			mu.Lock()
			ret++
			drop := dropReturnEvery > 0 && ret%dropReturnEvery == 0
			c := client
			mu.Unlock()
			if !drop && c != nil {
				front.WriteTo(buf[:n], c)
			}
		}
	}()
	t.Cleanup(func() { front.Close(); back.Close() })
	return front.LocalAddr().String()
}

func echoUp(t *testing.T, keys *keySet) string {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	addr, err := ServeEchoKeys(ctx, "127.0.0.1:0", keys)
	if err != nil {
		t.Fatal(err)
	}
	return addr
}

func TestLossIsSeparatedByDirection(t *testing.T) {
	resp := echoUp(t, newKeySet("team-key"))
	cases := []struct {
		name                     string
		dropFwd, dropRet         int
		wantFwd, wantRet, wantTo float64
	}{
		{"clean", 0, 0, 0, 0, 0},
		{"only on the way there (every 4th)", 4, 0, 25, 0, 25},
		{"only on the way back (every 5th)", 0, 5, 0, 20, 20},
		{"both ways", 5, 4, 20, 25, 40},
	}
	for _, c := range cases {
		path := lossyPath(t, resp, c.dropFwd, c.dropRet)
		st, err := voiceTest(context.Background(), path, "team-key", 100, 2*time.Millisecond, 172)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if !st.Directional {
			t.Fatalf("%s: a current responder gives directional loss", c.name)
		}
		if d := st.FwdLossPct - c.wantFwd; d < -4 || d > 4 {
			t.Errorf("%s: loss on the way there %.1f%%, want about %.0f%%", c.name, st.FwdLossPct, c.wantFwd)
		}
		if d := st.RetLossPct - c.wantRet; d < -5 || d > 5 {
			t.Errorf("%s: loss on the way back %.1f%%, want about %.0f%%", c.name, st.RetLossPct, c.wantRet)
		}
		if d := st.LossPct - c.wantTo; d < -5 || d > 5 {
			t.Errorf("%s: round-trip loss %.1f%%, want about %.0f%%", c.name, st.LossPct, c.wantTo)
		}
	}
}

func TestAnOlderResponderStillWorksAndSaysNothingAboutDirection(t *testing.T) {
	// a responder that reflects the packet unchanged, as before the extension
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	key := "k"
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if n >= pktHeader && [8]byte(buf[4:12]) == keyTag(key) {
				pc.WriteTo(buf[:n], from)
			}
		}
	}()
	st, err := voiceTest(context.Background(), pc.LocalAddr().String(), key, 30, 2*time.Millisecond, 172)
	if err != nil || st.Received != 30 || st.Directional {
		t.Fatalf("%+v %v", st, err)
	}
}

func TestResponderKeysCanChangeWhileItRuns(t *testing.T) {
	keys := newKeySet("old")
	resp := echoUp(t, keys)
	try := func(key string) bool {
		st, err := voiceTest(context.Background(), resp, key, 5, time.Millisecond, 100)
		return err == nil && st.Received > 0
	}
	if !try("old") || try("new") {
		t.Fatal("only the current key is accepted")
	}
	keys.set("old", "new") // the control plane's key arrives next to the local one
	if !try("old") || !try("new") || try("other") {
		t.Fatal("both keys are accepted, others are not")
	}
	keys.set()
	if !try("anything") {
		t.Fatal("no keys at all means open, as before")
	}
}

func TestSessionCountsDoNotGrowWithoutBound(t *testing.T) {
	var s sessions
	for i := uint64(1); i <= maxSession+500; i++ {
		s.bump(i)
	}
	if len(s.m) > maxSession {
		t.Fatalf("%d sessions kept", len(s.m))
	}
	if s.bump(1) != 2 {
		t.Fatal("a known session keeps counting")
	}
}
