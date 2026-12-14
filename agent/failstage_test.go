package main

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

// Every kind of check that fails says the stage it stopped in, so the run page can say what the failure points at; a connection that was
// refused names the port.
func TestFailuresNameTheirStage(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	closed := l.Addr().String()
	l.Close()
	pc, _ := net.ListenPacket("udp", "127.0.0.1:0")
	udpClosed := pc.LocalAddr().String()
	pc.Close()

	stageOf := func(o runOutput) string {
		d := map[string]any{}
		_ = json.Unmarshal(o.Result.Data, &d)
		s, _ := d["failed_phase"].(string)
		return s
	}
	tcp := map[string]runOutput{
		"postgres": runPostgres(ctx, Check{Target: closed}),
		"mysql":    runMySQL(ctx, Check{Target: closed}),
		"redis":    runRedis(ctx, Check{Target: closed}),
		"mongodb":  runMongo(ctx, Check{Target: closed}),
		"grpc":     runGRPC(ctx, Check{Target: closed, Config: map[string]any{"tls": false}}),
		"tcp":      runTCP(ctx, Check{Target: closed}),
	}
	for name, o := range tcp {
		if o.Result.Status != "failed" || stageOf(o) != stageConnect || !strings.Contains(o.Result.Error, "Could not connect to "+closed) {
			t.Errorf("%s: want a connect failure naming %s, got %q (stage %q)", name, closed, o.Result.Error, stageOf(o))
		}
	}
	udp := map[string]runOutput{
		"ntp": runNTP(ctx, Check{Target: udpClosed}),
		"sip": runSIP(ctx, Check{Target: udpClosed}),
		"dns": runDNS(ctx, Check{Target: "example.test", Config: map[string]any{"server": udpClosed, "record_type": "SOA"}}),
	}
	for name, o := range udp {
		if o.Result.Status != "failed" || stageOf(o) != stageConnect || !strings.Contains(o.Result.Error, "port is closed") {
			t.Errorf("%s: want the closed port said plainly, got %q (stage %q)", name, o.Result.Error, stageOf(o))
		}
	}

	// A question nobody answers is the reply stage, not the connection.
	silent, _ := net.ListenPacket("udp", "127.0.0.1:0")
	defer silent.Close()
	short, cancel2 := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel2()
	if o := runNTP(short, Check{Target: silent.LocalAddr().String()}); stageOf(o) != stageReply || !strings.Contains(o.Result.Error, "no NTP answer") {
		t.Errorf("silent NTP server: got %q (stage %q)", o.Result.Error, stageOf(o))
	}
}

// A run says which address answered, for kinds of check that do not say it themselves, and leaves alone one that does.
func TestRunSaysWhichAddressAnswered(t *testing.T) {
	t.Setenv("AGENT_ALLOW_LOOPBACK", "true")
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	a := &Agent{}
	o := a.runAttempt(context.Background(), Job{Check: Check{Type: "tcp", Target: l.Addr().String(), Config: map[string]any{"network_path": false}}})
	d := map[string]any{}
	_ = json.Unmarshal(o.Result.Data, &d)
	if d["remote_addr"] != l.Addr().String() {
		t.Fatalf("tcp run: remote_addr %v, want %s", d["remote_addr"], l.Addr())
	}

	if got := withRemoteAddr(runOutput{Result: Result{Data: mustJSON(map[string]any{"server_version": "1"})}}, "192.0.2.7:5432"); !strings.Contains(string(got.Result.Data), `"remote_addr":"192.0.2.7:5432"`) {
		t.Fatalf("added to existing data: %s", got.Result.Data)
	}
	if got := withRemoteAddr(runOutput{Result: Result{Data: mustJSON(map[string]any{"remote_addr": "proxy:3128"})}}, "192.0.2.7:443"); !strings.Contains(string(got.Result.Data), "proxy:3128") {
		t.Fatalf("a check's own remote_addr must stay: %s", got.Result.Data)
	}
	if got := withRemoteAddr(runOutput{}, ""); got.Result.Data != nil {
		t.Fatalf("nothing reached, nothing added: %s", got.Result.Data)
	}
}
