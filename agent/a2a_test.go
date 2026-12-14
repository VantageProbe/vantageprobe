package main

import (
	"context"
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func peerAt(t *testing.T, name, addr, key string) map[string]any {
	t.Helper()
	h, p, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(p)
	return map[string]any{"id": name + "-id", "name": name, "host": h, "port": float64(port), "key": key}
}

func a2aCheck(peers ...map[string]any) Check {
	var raw []any
	for _, p := range peers {
		raw = append(raw, p)
	}
	return Check{Type: "a2a", Config: map[string]any{"peers": raw, "packets": float64(20), "interval_ms": float64(5)}}
}

type a2aOut struct {
	Peers  []PeerResult `json:"peers"`
	Worst  float64      `json:"worst_loss_pct"`
	Failed int          `json:"failed_peers"`
	OK     int          `json:"ok_peers"`
}

func decodeA2A(t *testing.T, out runOutput) a2aOut {
	t.Helper()
	var d a2aOut
	if err := json.Unmarshal(out.Result.Data, &d); err != nil {
		t.Fatalf("%s: %v", out.Result.Data, err)
	}
	return d
}

func byPeer(d a2aOut, name string) PeerResult {
	for _, p := range d.Peers {
		if p.Name == name {
			return p
		}
	}
	return PeerResult{}
}

func TestA2ATestsEveryPeerAndExplainsTheOnesThatDoNotAnswer(t *testing.T) {
	good := echoUp(t, newKeySet("team"))

	// something listens on TCP only: UDP is "blocked" (or the key differs)
	tl, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tl.Close()
	go func() {
		for {
			c, err := tl.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	// a port nothing listens on: the machine answers with a reset
	closed, _ := net.Listen("tcp", "127.0.0.1:0")
	closedAddr := closed.Addr().String()
	closed.Close()

	out := runA2A(context.Background(), a2aCheck(peerAt(t, "fra", good, "team"), peerAt(t, "udp-only", tl.Addr().String(), "team"), peerAt(t, "dead", closedAddr, "team")))
	d := decodeA2A(t, out)
	if out.Result.Status != "failed" || d.OK != 1 || d.Failed != 2 || len(d.Peers) != 3 {
		t.Fatalf("%s: %+v", out.Result.Status, d)
	}
	if p := byPeer(d, "fra"); p.Status != "ok" || p.Received == 0 || !p.Direction || p.RTTMax < p.RTTMin {
		t.Errorf("a healthy path: %+v", p)
	}
	if p := byPeer(d, "udp-only"); p.Status != "unreachable" || p.Class != classUDPBlocked || !strings.Contains(p.Error, "UDP") || p.LossPct != 100 {
		t.Errorf("udp blocked: %+v", p)
	}
	if p := byPeer(d, "dead"); p.Status != "unreachable" || p.Class != classRefused || !strings.Contains(p.Error, "AGENT_ECHO_LISTEN") {
		t.Errorf("nothing listening: %+v", p)
	}
	if !strings.Contains(out.Result.Error, "2 of 3 paths failing") || !strings.Contains(out.Result.Error, "udp-only") || !strings.Contains(out.Result.Error, "dead") || d.Worst != 100 {
		t.Errorf("summary: %q worst %v", out.Result.Error, d.Worst)
	}
}

func TestA2AAllPathsHealthyPasses(t *testing.T) {
	a, b := echoUp(t, newKeySet("team")), echoUp(t, newKeySet("team"))
	out := runA2A(context.Background(), a2aCheck(peerAt(t, "a", a, "team"), peerAt(t, "b", b, "team")))
	d := decodeA2A(t, out)
	if out.Result.Status != "passed" || out.Result.Error != "" || d.OK != 2 || d.Failed != 0 || d.Worst != 0 || out.Result.Steps["rtt"] < 0 {
		t.Fatalf("%+v %+v", out.Result, d)
	}
}

func TestA2AWrongKeyLooksLikeUDPBlockedNotLikeAnOpenPort(t *testing.T) {
	resp := echoUp(t, newKeySet("right"))
	d := decodeA2A(t, runA2A(context.Background(), a2aCheck(peerAt(t, "x", resp, "wrong"))))
	if p := byPeer(d, "x"); p.Status != "unreachable" || p.Class != classUDPBlocked || !strings.Contains(p.Error, "different key") {
		t.Fatalf("%+v", p)
	}
}

func TestA2AReportsWhichWayTheLossIsOnAndFailsPastTheLimit(t *testing.T) {
	resp := echoUp(t, newKeySet("team"))
	path := lossyPath(t, resp, 4, 0) // a quarter of the packets are lost on the way there only
	c := a2aCheck(peerAt(t, "lossy", path, "team"))
	c.Config["packets"] = float64(100)
	c.Config["interval_ms"] = float64(5)
	out := runA2A(context.Background(), c)
	p := byPeer(decodeA2A(t, out), "lossy")
	if p.Status != "bad" || p.FwdLoss < 15 || p.RetLoss > 5 || !strings.Contains(p.Error, "mostly on the way there") {
		t.Fatalf("%+v", p)
	}
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "lossy") {
		t.Fatalf("%+v", out.Result)
	}
	c.Config["max_loss_pct"] = float64(50) // the same path is fine when the limit allows it
	if o := runA2A(context.Background(), c); o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	c.Config["max_loss_pct"] = float64(90)
	c.Config["max_rtt_ms"] = float64(0)
	c.Config["max_jitter_ms"] = float64(0)
}

func TestA2ANeedsPeersAndIgnoresMalformedOnes(t *testing.T) {
	out := runA2A(context.Background(), Check{Type: "a2a", Config: map[string]any{}})
	if out.Result.Status != "failed" || !strings.Contains(out.Result.Error, "AGENT_ECHO_LISTEN") {
		t.Fatalf("%+v", out.Result)
	}
	c := Check{Type: "a2a", Config: map[string]any{"peers": []any{map[string]any{"host": "", "port": 7070.0}, map[string]any{"host": "h", "port": 0.0}, map[string]any{"host": "h", "port": 70000.0}, "junk", nil}}}
	if peers := peersFrom(c.Config); len(peers) != 0 {
		t.Fatalf("%+v", peers)
	}
}

type timeoutErr struct{}

func (timeoutErr) Error() string   { return "dial tcp 203.0.113.7:7070: i/o timeout" }
func (timeoutErr) Timeout() bool   { return true }
func (timeoutErr) Temporary() bool { return true }

func TestClassifyTellsAFirewallFromAClosedPortFromBlockedUDP(t *testing.T) {
	orig := dialTCP
	defer func() { dialTCP = orig }()
	cases := []struct {
		name  string
		err   error
		class string
		text  string
	}{
		{"packets dropped on the way", timeoutErr{}, classFiltered, "firewall is dropping it"},
		{"reset by the machine", &net.OpError{Op: "dial", Err: syscallRefused()}, classRefused, "nothing is listening"},
		{"no route", &net.OpError{Op: "dial", Err: syscallUnreachable()}, classFiltered, "cannot reach"},
	}
	for _, c := range cases {
		dialTCP = func(ctx context.Context, addr string) (net.Conn, error) { return nil, c.err }
		class, why := classify(context.Background(), "10.9.8.7", 7070)
		if class != c.class || !strings.Contains(why, c.text) {
			t.Errorf("%s: %q %q", c.name, class, why)
		}
	}
	client, server := net.Pipe()
	defer server.Close()
	dialTCP = func(ctx context.Context, addr string) (net.Conn, error) { return client, nil }
	if class, why := classify(context.Background(), "10.9.8.7", 7070); class != classUDPBlocked || !strings.Contains(why, "TCP port 7070 connects but UDP gets no reply") {
		t.Errorf("tcp ok: %q %q", class, why)
	}
}

func TestTheTeamKeyArrivesInTheHeartbeatReplyAndOpensTheResponder(t *testing.T) {
	keys := &keySet{strict: true}
	keys.set("") // no local key
	resp := echoUp(t, keys)
	try := func(key string) bool {
		st, err := voiceTest(context.Background(), resp, key, 5, time.Millisecond, 100)
		return err == nil && st.Received > 0
	}
	if try("anything") || try("") {
		t.Fatal("a responder waiting for the team key accepts nobody")
	}
	keys.set("", "team-key-from-control-plane")
	if !try("team-key-from-control-plane") || try("someone-else") {
		t.Fatal("it accepts the team key and nothing else")
	}
	open := &keySet{}
	open.set("")
	if !(func() bool { _, _ = open, 0; return open.accepts([8]byte{1}) })() {
		t.Fatal("a non-strict set with no keys is open, as before")
	}
}

func syscallRefused() error     { return syscall.ECONNREFUSED }
func syscallUnreachable() error { return syscall.ENETUNREACH }

func TestOpenResponderStaysOpenWhenTheTeamKeyArrives(t *testing.T) {
	keys := &keySet{strict: true, anyone: true}
	keys.set("")
	resp := echoUp(t, keys)
	try := func(key string) bool {
		st, err := voiceTest(context.Background(), resp, key, 5, time.Millisecond, 100)
		return err == nil && st.Received > 0
	}
	if !try("whatever") {
		t.Fatal("open means anyone")
	}
	keys.set("", "team-key") // the control plane's key arrives; the operator asked for open
	if !try("whatever") || !try("team-key") {
		t.Fatal("AGENT_ECHO_OPEN keeps accepting anyone after a key is set")
	}
}
