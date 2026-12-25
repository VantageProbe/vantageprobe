package main

import (
	"encoding/json"
	"maps"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// forgetPaths has every path and proxy measured anew.
func forgetPaths() {
	for _, forget := range []func(){
		func() { paths.mu.Lock(); defer paths.mu.Unlock(); paths.known = nil },
		func() { proxies.mu.Lock(); defer proxies.mu.Unlock(); proxies.known = nil },
	} {
		forget()
	}
}

// withNetwork is what a finished run looks like once all that was measured for it is there.
func withNetwork(c Check, out runOutput) runOutput {
	return whole(startNetwork(c).finish(out))
}

func whole(out runOutput) runOutput {
	if l := out.Result.late; l != nil {
		l.wait(nil)
		out.Result.Data, out.Result.late = l.into(out.Result.Data), nil
	}
	return out
}

func without(c Check, key string) Check {
	cfg := maps.Clone(c.Config)
	if cfg == nil {
		cfg = map[string]any{}
	}
	cfg[key] = false
	c.Config = cfg
	return c
}

// withNetworkPath looks at the path alone, withProxyMetrics at the proxy alone.
func withNetworkPath(c Check, out runOutput) runOutput {
	return withNetwork(without(c, "proxy_metrics"), out)
}
func withProxyMetrics(c Check, out runOutput) runOutput {
	return withNetwork(without(c, "network_path"), out)
}

func TestAMeasurementIsSharedReusedAndMadeAgainInTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var k keeper[int]
		calls := 0
		take := func(window time.Duration) (val int, waited time.Duration) {
			began := time.Now()
			m := k.get("a", window, func() (int, bool) {
				calls++
				n := calls
				time.Sleep(5 * time.Second)
				return n, true
			})
			<-m.done
			return m.val, time.Since(began)
		}
		// two at the same moment are one measurement
		var both sync.WaitGroup
		for range 2 {
			both.Go(func() {
				if v, waited := take(5 * time.Minute); v != 1 || waited != 5*time.Second {
					t.Errorf("%d after %v", v, waited)
				}
			})
		}
		both.Wait()
		// a run every 30 seconds always finds one that is not older than five minutes
		for i := range 60 {
			time.Sleep(30 * time.Second)
			if _, waited := take(5 * time.Minute); waited != 0 {
				t.Fatalf("run %d waited %v", i, waited)
			}
		}
		if calls < 6 || calls > 8 {
			t.Fatalf("%d measurements in half an hour", calls)
		}
		// one that comes seldom has its own made, and is not measured for in between
		time.Sleep(20 * time.Minute)
		before := calls
		if v, waited := take(5 * time.Minute); v != before+1 || waited != 5*time.Second {
			t.Fatalf("%d after %v", v, waited)
		}
		// a failing run takes nothing older than a minute
		time.Sleep(90 * time.Second)
		if v, _ := take(time.Minute); v != before+2 {
			t.Fatalf("a failing run got %d", v)
		}
		time.Sleep(3 * time.Hour)
		k.get("b", time.Minute, func() (int, bool) { return 0, true })
		synctest.Wait()
		if len(k.known) != 1 {
			t.Fatalf("what nobody asks for any more is still there: %d", len(k.known))
		}
	})
}

func TestOneThatFoundNothingServesForAMinuteOnly(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var k keeper[int]
		calls := 0
		get := func() { <-k.get("a", 5*time.Minute, func() (int, bool) { calls++; return 0, false }).done }
		get()
		get()
		if calls != 1 {
			t.Fatalf("%d", calls)
		}
		time.Sleep(61 * time.Second)
		get()
		if calls != 2 {
			t.Fatalf("%d", calls)
		}
	})
}

func TestATraceThatWaitsTooLongForOthersIsGivenUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		k := keeper[string]{slots: make(chan struct{}, 1), crowded: "crowded"}
		slow := func() (string, bool) { time.Sleep(90 * time.Second); return "found", true }
		first := k.get("a", time.Hour, slow)
		synctest.Wait()
		second := k.get("b", time.Hour, slow)
		<-second.done
		<-first.done
		if first.val != "found" || second.val != "crowded" || second.good {
			t.Fatalf("%q %q", first.val, second.val)
		}
	})
}

func TestTheReuseTimeIsTheChecksToChoose(t *testing.T) {
	if pathReuse(Check{}) != 5*time.Minute {
		t.Fatal("five minutes")
	}
	for in, want := range map[float64]time.Duration{10: time.Minute, 120: 2 * time.Minute, 99999: time.Hour} {
		if got := pathReuse(Check{Config: map[string]any{"network_path_every_s": in}}); got != want {
			t.Errorf("%v: %v", in, got)
		}
	}
}

func TestAProxyIsMeasuredWithoutBeingAskedAndNothingIsAddedWhenThereIsNone(t *testing.T) {
	in := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}}
	// no proxy in effect: no section, nothing to turn on
	if out := withProxyMetrics(Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": "direct"}}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatalf("no proxy, no section: %s", out.Result.Data)
	}
	// turned off even with a proxy
	if out := withProxyMetrics(Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": "http://127.0.0.1:9", "proxy_metrics": false}}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatal("turned off")
	}
	// a proxy and nothing said: measured
	out := withProxyMetrics(Check{Type: "http", Target: "http://127.0.0.1:1/", Config: map[string]any{"proxy": "http://127.0.0.1:9", "proxy_probes": float64(3), "proxy_path": false}}, in)
	var d map[string]any
	_ = json.Unmarshal(out.Result.Data, &d)
	p, _ := d["proxy"].(map[string]any)
	if p == nil || p["used"] != true || p["address"] != "127.0.0.1:9" {
		t.Fatalf("a proxy in effect is measured by default: %s", out.Result.Data)
	}
}

func TestTheNetworkPathIsOnUnlessTheAgentIsToldNotTo(t *testing.T) {
	t.Setenv("NETWORK_PATH", "")
	if !pathDefault() {
		t.Fatal("on by default")
	}
	t.Setenv("NETWORK_PATH", "off")
	if pathDefault() {
		t.Fatal("off when the agent says so")
	}
	// off for the agent, but a check that asks by name still gets it
	in := runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}}
	if out := withNetworkPath(Check{Type: "http", Target: "https://x.example"}, in); string(out.Result.Data) != string(in.Result.Data) {
		t.Fatal("agent-wide off leaves the data alone")
	}
}

func TestThePathIsMeasuredWhileTheCheckRunsAndFoldedIntoItsResult(t *testing.T) {
	bin, _ := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)
	forgetPaths()
	c := Check{Type: "http", Target: "https://shop.example.com/", Config: map[string]any{"network_path": true, "proxy": "direct", "rdns": false}}
	run := startNetwork(c)
	<-run.path.done // it is there before the check is over
	out := run.finish(runOutput{Result: Result{Status: "passed", Data: mustJSON(map[string]any{"status_code": 200})}})
	var d map[string]any
	_ = json.Unmarshal(out.Result.Data, &d)
	if hs, _ := d["hops"].([]any); out.Result.late != nil || len(hs) == 0 || d["path_target"] != "shop.example.com" || d["status_code"] != float64(200) {
		t.Fatalf("the hops join the result and the result is kept: %s", out.Result.Data)
	}
	if d["path_measured_at"] != nil {
		t.Fatalf("a path measured for this run does not say it was reused: %v", d["path_measured_at"])
	}
	// the next run reuses it and says when it was measured
	paths.mu.Lock()
	paths.known["site|shop.example.com:443"].last.at = time.Now().Add(-3 * time.Minute)
	paths.mu.Unlock()
	out2 := startNetwork(c).finish(runOutput{Result: Result{Status: "passed"}})
	var d2 map[string]any
	_ = json.Unmarshal(out2.Result.Data, &d2)
	if out2.Result.late != nil || d2["path_measured_at"] == nil {
		t.Fatalf("a reused path says when it was measured: %s", out2.Result.Data)
	}
	// that is too old for a run that fails, which does not wait for the new one either
	run = startNetwork(c)
	out3 := run.finish(runOutput{Result: Result{Status: "failed"}})
	if out3.Result.late == nil || strings.Contains(string(out3.Result.Data), "hops") || !strings.Contains(string(out3.Result.Data), "shop.example.com") {
		t.Fatalf("it measures again, beside the result: %s", out3.Result.Data)
	}
	if all := string(whole(out3).Result.Data); !strings.Contains(all, `"hops"`) || strings.Contains(all, "path_measured_at") {
		t.Fatalf("%s", all)
	}
}

func TestWhatFollowsLaterHoldsNoSecretEither(t *testing.T) {
	bin, _ := fakeMTR(t, sampleMTR)
	t.Setenv("MTR_BIN", bin)
	forgetPaths()
	c := Check{Type: "http", Target: "https://hidden-host.example.com/", Config: map[string]any{"network_path": true, "proxy": "direct", "rdns": false}}
	out := scrubOutput(startNetwork(c).finish(runOutput{Result: Result{Status: "failed"}}), map[string]string{"HOST": "hidden-host"})
	if out.Result.late == nil {
		t.Fatal("nothing follows")
	}
	out.Result.late.wait(nil)
	if s := string(out.Result.Data) + string(out.Result.late.adds()); strings.Contains(s, "hidden-host") || !strings.Contains(s, "***.example.com") {
		t.Fatalf("%s", s)
	}
}

func TestAProxyWithoutLossSaysSo(t *testing.T) {
	for want, st := range map[string]proxyStats{
		`{"used":true,"address":"p:1","sent":3,"min_ms":1,"avg_ms":1,"max_ms":1,"received":3,"loss_pct":0,"jitter_ms":0}`: {Used: true, Address: "p:1", Sent: 3, Received: 3, MinMs: 1, AvgMs: 1, MaxMs: 1},
		`{"used":true,"sent":3,"received":0,"loss_pct":100}`:                                                              {Used: true, Sent: 3, LossPct: 100},
		`{"used":true,"address":"p:1"}`:                                                                                   {Used: true, Address: "p:1"},
	} {
		var a, b any
		got := mustJSON(st)
		if json.Unmarshal(got, &a) != nil || json.Unmarshal([]byte(want), &b) != nil || !reflect.DeepEqual(a, b) {
			t.Errorf("%s\nwant %s", got, want)
		}
	}
}
