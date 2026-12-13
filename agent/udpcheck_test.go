package main

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

// udpEcho answers every datagram with "pong " and the datagram, so a test can expect a known reply.
func udpEcho(t *testing.T) string {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = pc.WriteTo(append([]byte("pong "), buf[:n]...), from)
		}
	}()
	return pc.LocalAddr().String()
}

func udpData(o runOutput) map[string]any {
	d := map[string]any{}
	_ = json.Unmarshal(o.Result.Data, &d)
	return d
}

func TestUDPCheck(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	echo := udpEcho(t)

	cases := []struct {
		name   string
		cfg    map[string]any
		status string
		stage  string
		inErr  string
	}{
		{"any answer passes", map[string]any{"payload": "ping"}, "passed", "", ""},
		{"contains", map[string]any{"payload": "ping", "expect": "pong"}, "passed", "", ""},
		{"equals", map[string]any{"payload": "ping", "expect": "pong ping", "match": "equals"}, "passed", "", ""},
		{"regex", map[string]any{"payload": "ping", "expect": `^pong \w+$`, "match": "regex"}, "passed", "", ""},
		{"hex message and hex expectation", map[string]any{"payload": "de ad be ef", "payload_hex": true, "expect": "deadbeef", "expect_hex": true}, "passed", "", ""},
		{"wrong answer", map[string]any{"payload": "ping", "expect": "hello"}, "failed", "", `does not contain the expected "hello"`},
		{"not equal", map[string]any{"payload": "ping", "expect": "pong", "match": "equals"}, "failed", "", "does not equal"},
		{"bad pattern", map[string]any{"payload": "ping", "expect": "(", "match": "regex"}, "failed", "", "not a valid regular expression"},
		{"bad hex", map[string]any{"payload": "zz", "payload_hex": true}, "failed", stageSend, "not valid hex"},
		{"nothing to send", map[string]any{}, "failed", stageSend, "no message"},
	}
	for _, tc := range cases {
		o := runUDP(ctx, Check{Target: echo, Config: tc.cfg})
		d := udpData(o)
		if o.Result.Status != tc.status || (d["failed_phase"] != nil) != (tc.stage != "") || (tc.stage != "" && d["failed_phase"] != tc.stage) || !strings.Contains(o.Result.Error, tc.inErr) {
			t.Errorf("%s: got %s %q (stage %v)", tc.name, o.Result.Status, o.Result.Error, d["failed_phase"])
		}
		if o.Result.Status == "passed" {
			if d["remote_addr"] != echo || d["bytes_received"] == nil || o.Result.Steps["rtt"] < 0 {
				t.Errorf("%s: a passing run says who answered, how much and how fast: %s %v", tc.name, o.Result.Data, o.Result.Steps)
			}
		}
	}

	// What came back is kept so the page can show it: text as text, anything else as hex.
	if d := udpData(runUDP(ctx, Check{Target: echo, Config: map[string]any{"payload": "ping"}})); d["reply"] != "pong ping" || d["reply_format"] != "text" {
		t.Errorf("text reply: %v", d)
	}
	if d := udpData(runUDP(ctx, Check{Target: echo, Config: map[string]any{"payload": "0001", "payload_hex": true}})); d["reply"] != "706f6e67200001" || d["reply_format"] != "hex" {
		t.Errorf("binary reply: %v", d)
	}

	// A port with nothing on it is the connection; a server that keeps quiet is the reply.
	pc, _ := net.ListenPacket("udp", "127.0.0.1:0")
	closed := pc.LocalAddr().String()
	pc.Close()
	if o := runUDP(ctx, Check{Target: closed, Config: map[string]any{"payload": "ping"}}); udpData(o)["failed_phase"] != stageConnect || !strings.Contains(o.Result.Error, "port is closed") {
		t.Errorf("closed port: %q %v", o.Result.Error, udpData(o)["failed_phase"])
	}
	silent, _ := net.ListenPacket("udp", "127.0.0.1:0")
	defer silent.Close()
	short, cancel2 := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel2()
	if o := runUDP(short, Check{Target: silent.LocalAddr().String(), Config: map[string]any{"payload": "ping"}}); udpData(o)["failed_phase"] != stageReply || !strings.Contains(o.Result.Error, "no UDP answer") {
		t.Errorf("silent server: %q %v", o.Result.Error, udpData(o)["failed_phase"])
	}

	if o := runUDP(ctx, Check{Target: "127.0.0.1", Config: map[string]any{"payload": "ping"}}); !strings.Contains(o.Result.Error, "needs a port") {
		t.Errorf("no port: %q", o.Result.Error)
	}
}
