package main

import (
	"context"
	"math/rand"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func startResponder(t *testing.T, key string) string {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	addr, err := ServeEcho(ctx, "127.0.0.1:0", key)
	if err != nil {
		t.Fatal(err)
	}
	return addr
}

// lossyProxy forwards UDP to target, dropping a share of packets and delaying others by a random
// amount.
func lossyProxy(t *testing.T, target string, dropPct int, maxDelay time.Duration) string {
	pc, _ := net.ListenPacket("udp", "127.0.0.1:0")
	t.Cleanup(func() { pc.Close() })
	up, _ := net.Dial("udp", target)
	t.Cleanup(func() { up.Close() })
	var client atomic.Value // net.Addr: written by the reader goroutine, read by the reply goroutine
	go func() {
		buf := make([]byte, 2048)
		seen := 0
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			client.Store(from)
			// an even spread of drops, not a coin toss: over the hundred or so packets a test sends, chance alone
			// sometimes gave half the loss asked for
			seen++
			if seen*dropPct/100 > (seen-1)*dropPct/100 {
				continue
			}
			p := append([]byte(nil), buf[:n]...)
			go func() {
				time.Sleep(time.Duration(rand.Int63n(int64(maxDelay) + 1)))
				up.Write(p)
			}()
		}
	}()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, err := up.Read(buf)
			if err != nil {
				return
			}
			if c, ok := client.Load().(net.Addr); ok {
				pc.WriteTo(buf[:n], c)
			}
		}
	}()
	return pc.LocalAddr().String()
}

func TestEModel(t *testing.T) {
	r, mos := emodel(20, 0)
	if mos < 4.3 || r < 90 {
		t.Fatalf("a clean short path is toll quality: R=%v MOS=%v", r, mos)
	}
	_, lossy := emodel(20, 5)
	_, slow := emodel(400, 0)
	_, awful := emodel(500, 30)
	if !(lossy < mos && slow < mos && awful < lossy && awful >= 1) {
		t.Fatalf("clean %v, 5%% loss %v, 400 ms %v, awful %v", mos, lossy, slow, awful)
	}
}

func TestVoiceCleanPath(t *testing.T) {
	addr := startResponder(t, "k1")
	o := runPerf(ctx5(t), Check{Target: addr, Config: map[string]any{"mode": "voice", "key": "k1", "seconds": float64(1), "max_loss_pct": float64(1), "min_mos": "4.0", "max_jitter_ms": float64(20)}})
	d := decode(t, o)
	if o.Result.Status != "passed" || d["sent"].(float64) != 50 || d["loss_pct"].(float64) != 0 || d["mos"].(float64) < 4.2 || d["dest_loss_pct"].(float64) != 0 {
		t.Fatalf("%+v %v", o.Result, d)
	}
}

func TestVoiceSeesLossJitterAndFailsThresholds(t *testing.T) {
	addr := startResponder(t, "")
	proxy := lossyProxy(t, addr, 20, 40*time.Millisecond)
	o := runPerf(ctx5t(t), Check{Target: proxy, Config: map[string]any{"mode": "voice", "seconds": float64(2), "max_loss_pct": float64(5), "max_jitter_ms": float64(2), "min_mos": "4.3"}})
	d := decode(t, o)
	loss := d["loss_pct"].(float64)
	if loss < 8 || loss > 35 {
		t.Fatalf("a 20%% drop proxy should show roughly that, got %v", loss)
	}
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "packet loss") || !strings.Contains(o.Result.Error, "jitter") || !strings.Contains(o.Result.Error, "MOS") {
		t.Fatalf("%+v", o.Result)
	}
	if d["jitter_ms"].(float64) <= 0 || d["rtt_max_ms"].(float64) <= d["rtt_min_ms"].(float64) {
		t.Fatalf("delay variation should be visible: %v", d)
	}
}

func TestResponderKeysAndUnreachable(t *testing.T) {
	addr := startResponder(t, "right")
	short, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	o := runPerf(short, Check{Target: addr, Config: map[string]any{"mode": "latency", "key": "wrong", "seconds": float64(1)}})
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "no replies") {
		t.Fatalf("the wrong key must get no answer: %+v", o.Result)
	}
	o = runPerf(ctx5(t), Check{Target: addr, Config: map[string]any{"mode": "bandwidth", "key": "wrong", "seconds": float64(1)}})
	if o.Result.Status != "failed" {
		t.Fatalf("bandwidth with the wrong key must fail: %+v", o.Result)
	}
	if o = runPerf(ctx5(t), Check{Target: addr, Config: map[string]any{"mode": "warp"}}); !strings.Contains(o.Result.Error, "unknown mode") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestBandwidth(t *testing.T) {
	addr := startResponder(t, "bw")
	o := runPerf(ctx5(t), Check{Target: addr, Config: map[string]any{"mode": "bandwidth", "key": "bw", "seconds": float64(1), "min_upload_mbps": float64(50), "min_download_mbps": float64(50)}})
	d := decode(t, o)
	if o.Result.Status != "passed" || d["upload_mbps"].(float64) < 50 || d["download_mbps"].(float64) < 50 {
		t.Fatalf("loopback should be fast: %+v %v", o.Result, d)
	}
	o = runPerf(ctx5(t), Check{Target: addr, Config: map[string]any{"mode": "bandwidth", "key": "bw", "seconds": float64(1), "min_upload_mbps": float64(1000000)}})
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "upload") || !strings.Contains(o.Result.Error, "minimum") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestAdoptTeamKeyKeepsTheLastGoodKey(t *testing.T) {
	saved := echoKeys
	defer func() { echoKeys = saved }()
	echoKeys = &keySet{strict: true}
	echoKeys.set()
	adoptTeamKey("team-key")
	if !echoKeys.accepts(keyTag("team-key")) {
		t.Fatal("the team key from the control plane is not accepted")
	}
	adoptTeamKey("") // a reply that carries no key must not wipe the one in use
	if !echoKeys.accepts(keyTag("team-key")) {
		t.Fatal("an empty key in a heartbeat reply removed the team key")
	}
	adoptTeamKey("rotated")
	if !echoKeys.accepts(keyTag("rotated")) || echoKeys.accepts(keyTag("team-key")) {
		t.Fatal("a new key should replace the old one")
	}
}

func TestVoiceDiscardsLatePackets(t *testing.T) {
	// a responder that delays every fifth reply past the playout buffer
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	go func() {
		buf := make([]byte, 2048)
		n := 0
		for {
			k, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			p := append([]byte(nil), buf[:k]...)
			n++
			if n%5 == 0 {
				go func() { time.Sleep(120 * time.Millisecond); _, _ = pc.WriteTo(p, from) }()
			} else {
				_, _ = pc.WriteTo(p, from)
			}
		}
	}()
	st, err := voiceTest(context.Background(), pc.LocalAddr().String(), "", 50, 5*time.Millisecond, 100)
	if err != nil {
		t.Fatal(err)
	}
	if st.Discards != 10 || st.DiscardPct != 20 {
		t.Fatalf("discards = %d (%.1f%%), want 10 (20%%)", st.Discards, st.DiscardPct)
	}
}

// The responder stamps when it received each packet, so the delay each way can be compared packet to
// packet. A responder that delays only the way back must show spread on the way back, not there.
func TestVoicePerDirectionDelay(t *testing.T) {
	addr, err := ServeEcho(ctx5(t), "127.0.0.1:0", "")
	if err != nil {
		t.Fatal(err)
	}
	st, err := voiceTest(context.Background(), addr, "", 40, 3*time.Millisecond, 172)
	if err != nil {
		t.Fatal(err)
	}
	if !st.OneWay {
		t.Fatal("a responder that stamps its packets gives per-direction delay")
	}
	if st.OneWayEstMs <= 0 || st.OneWayEstMs > st.RTTMin {
		t.Fatalf("one-way estimate %.3f ms, fastest round trip %.3f ms", st.OneWayEstMs, st.RTTMin)
	}
	if st.FwdSpreadMs < 0 || st.RetSpreadMs < 0 {
		t.Fatalf("spreads %f %f", st.FwdSpreadMs, st.RetSpreadMs)
	}
}

func TestVoiceDelayShowsWhichDirectionIsSlow(t *testing.T) {
	echo, err := ServeEcho(ctx5(t), "127.0.0.1:0", "")
	if err != nil {
		t.Fatal(err)
	}
	// a relay in front of the responder that holds every other reply for 30 ms: only the way back varies
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	go func() {
		up, _ := net.Dial("udp", echo)
		defer up.Close()
		buf := make([]byte, 2048)
		var from net.Addr
		var mu sync.Mutex
		go func() {
			rb := make([]byte, 2048)
			n := 0
			for {
				k, err := up.Read(rb)
				if err != nil {
					return
				}
				p := append([]byte(nil), rb[:k]...)
				n++
				mu.Lock()
				f := from
				mu.Unlock()
				if n%2 == 0 {
					time.AfterFunc(30*time.Millisecond, func() { _, _ = pc.WriteTo(p, f) })
				} else {
					_, _ = pc.WriteTo(p, f)
				}
			}
		}()
		for {
			k, f, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			mu.Lock()
			from = f
			mu.Unlock()
			_, _ = up.Write(buf[:k])
		}
	}()
	st, err := voiceTest(context.Background(), pc.LocalAddr().String(), "", 40, 5*time.Millisecond, 172)
	if err != nil {
		t.Fatal(err)
	}
	if !st.OneWay || st.RetSpreadMs < 20 || st.FwdSpreadMs > 10 {
		t.Fatalf("the slow way back must show: forward spread %.1f ms, return spread %.1f ms", st.FwdSpreadMs, st.RetSpreadMs)
	}
}

// With port 0 the responder takes a free UDP port and then needs the same number for TCP, which something else can hold:
// it must try another pair, not fail (CI saw "bind: address already in use").
func TestResponderFindsAPortFreeForBoth(t *testing.T) {
	var held []net.Listener
	t.Cleanup(func() {
		for _, l := range held {
			l.Close()
		}
	})
	for i := 0; i < 4000; i++ {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			break
		}
		held = append(held, l)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for i := 0; i < 500; i++ {
		if _, err := ServeEcho(ctx, "127.0.0.1:0", ""); err != nil {
			t.Fatalf("start %d, with %d TCP ports taken: %v", i, len(held), err)
		}
	}
}
