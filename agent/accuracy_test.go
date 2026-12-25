package main

import (
	"context"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// These tests hold the measurements to known answers: servers that delay, drop or shift the clock by an amount the test chose, and a check that must report
// that amount (within what the scheduler and the loopback allow), not just "a number".

// slowAccept hands each connection to the server only after a pause, so the handshake that follows starts late.
type slowAccept struct {
	net.Listener
	pause time.Duration
}

func (l slowAccept) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	time.Sleep(l.pause)
	return c, nil
}

// The lower bound is the accuracy check; a loaded machine can only make a phase late, so the upper bound leaves room for that
// while still being tighter than the 200 ms or more that a phase mixed up with its neighbour would add.
func within(t *testing.T, what string, got int64, lo, hi int64) {
	t.Helper()
	if got < lo || got > hi {
		t.Errorf("%s: measured %d ms, expected between %d and %d ms", what, got, lo, hi)
	}
}

func TestHTTPPhasesMatchTheDelaysTheServerWasGiven(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(300 * time.Millisecond) // waiting for the first byte
		w.WriteHeader(200)
		_, _ = w.Write([]byte(strings.Repeat("a", 1000)))
		w.(http.Flusher).Flush()
		time.Sleep(400 * time.Millisecond) // downloading
		_, _ = w.Write([]byte("end"))
	}))
	srv.Listener = slowAccept{srv.Listener, 200 * time.Millisecond} // the TLS handshake starts 200 ms late
	srv.StartTLS()
	defer srv.Close()
	out, _ := runDirect(t, srv.URL, 10*time.Second, map[string]any{"insecure_tls": true})
	if out.Result.Status != "passed" {
		t.Fatalf("%q", out.Result.Error)
	}
	s := out.Result.Steps
	within(t, "connect (a local TCP handshake)", s["connect"], 0, 40)
	within(t, "tls (200 ms before the server begins)", s["tls"], 200, 380)
	within(t, "wait (the server held the headers 300 ms)", s["wait"], 290, 450)
	within(t, "download (400 ms between the first byte and the end)", s["download"], 390, 560)
	var sum int64
	for _, v := range s {
		sum += v
	}
	if sum != out.Result.DurationMs {
		t.Errorf("the phases add up to the total: %v = %d, total %d", s, sum, out.Result.DurationMs)
	}
}

func TestNTPOffsetIsExactForASymmetricPathAndWrongByHalfTheAsymmetryOtherwise(t *testing.T) {
	// the server's clock is 400 ms ahead; the path is symmetric (no delay either way): the offset is the 400 ms
	addr := startNTP(t, &ntpFake{offset: 400 * time.Millisecond, stratum: 2})
	o := runNTP(ctx5(t), Check{Target: addr, Config: map[string]any{"max_offset_ms": float64(1000)}})
	d := decode(t, o)
	if got := d["offset_ms"].(float64); math.Abs(got-400) > 15 {
		t.Errorf("a clock 400 ms ahead over a symmetric path reads %v ms", got)
	}
	// a delay on the way in only (the fake sleeps before it answers): the offset formula assumes both ways take as long, so the error is half the difference
	addr = startNTP(t, &ntpFake{offset: 0, stratum: 2, delay: 200 * time.Millisecond})
	o = runNTP(ctx5(t), Check{Target: addr, Config: map[string]any{"max_offset_ms": float64(1000), "max_delay_ms": float64(1000)}})
	d = decode(t, o)
	if got := d["offset_ms"].(float64); math.Abs(got-(-100)) > 25 && math.Abs(got-100) > 25 {
		t.Errorf("200 ms of one-way delay on a correct clock should read as ±100 ms of offset (half the asymmetry), got %v", got)
	}
	if got := d["delay_ms"].(float64); math.Abs(got-200) > 30 {
		t.Errorf("the round trip is the 200 ms it was given, got %v", got)
	}
}

func TestADNSQueryIsTimedByTheServersAnswer(t *testing.T) {
	var delay atomic.Int64
	delay.Store(int64(250 * time.Millisecond))
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil || n < 12 {
				return
			}
			time.Sleep(time.Duration(delay.Load()))
			end := 12 // the end of the question: the name, then type and class
			for end < n && buf[end] != 0 {
				end += int(buf[end]) + 1
			}
			end += 5
			q := append([]byte(nil), buf[:end]...) // the resolver also sends an extra record, which an answer must not follow
			q[2], q[3] = 0x81, 0x80                // a response, recursion available
			q[6], q[7], q[8], q[9], q[10], q[11] = 0, 1, 0, 0, 0, 0
			ans := []byte{0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 7}
			_, _ = udp.WriteTo(append(q, ans...), from)
		}
	}()
	o := runDNS(ctx5(t), Check{Type: "dns", Target: "example.test", Config: map[string]any{"server": udp.LocalAddr().String()}})
	if o.Result.Status != "passed" {
		t.Fatalf("%q", o.Result.Error)
	}
	within(t, "the DNS lookup (the server answered after 250 ms)", o.Result.DurationMs, 240, 380)
}

// directionalProxy forwards UDP, dropping every nth packet on the way there and every mth on the way back (0 for none), and holding the packets on the way
// there for the given pause by the parity of their order (to give the voice test a known delay variation).
func directionalProxy(t *testing.T, target string, fwdEvery, retEvery int, pauses [2]time.Duration) string {
	pc, _ := net.ListenPacket("udp", "127.0.0.1:0")
	t.Cleanup(func() { pc.Close() })
	up, _ := net.Dial("udp", target)
	t.Cleanup(func() { up.Close() })
	var client atomic.Value
	var nf, nr atomic.Int64
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			client.Store(from)
			i := nf.Add(1)
			if fwdEvery > 0 && i%int64(fwdEvery) == 0 {
				continue
			}
			p := append([]byte(nil), buf[:n]...)
			go func(pause time.Duration) {
				time.Sleep(pause)
				up.Write(p)
			}(pauses[i%2])
		}
	}()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, err := up.Read(buf)
			if err != nil {
				return
			}
			i := nr.Add(1)
			if retEvery > 0 && i%int64(retEvery) == 0 {
				continue
			}
			if c, ok := client.Load().(net.Addr); ok {
				pc.WriteTo(buf[:n], c)
			}
		}
	}()
	return pc.LocalAddr().String()
}

func TestVoiceSplitsLossByDirection(t *testing.T) {
	addr := startResponder(t, "")
	// one packet in four lost on the way there: about 25% there, none back
	px := directionalProxy(t, addr, 4, 0, [2]time.Duration{})
	d := decode(t, runPerf(ctx5t(t), Check{Target: px, Config: map[string]any{"mode": "voice", "seconds": float64(2), "max_loss_pct": float64(90)}}))
	if loss := d["loss_pct"].(float64); math.Abs(loss-25) > 4 {
		t.Errorf("a quarter of the packets dropped, the loss reads %v", loss)
	}
	if fwd, ret := d["loss_fwd_pct"].(float64), d["loss_ret_pct"].(float64); math.Abs(fwd-25) > 4 || ret > 2 {
		t.Errorf("all the loss was on the way there: forward %v, back %v", fwd, ret)
	}
	// one reply in four lost on the way back: about 25% back, none there (a lost final reply makes the forward figure a little high, which is documented)
	px = directionalProxy(t, addr, 0, 4, [2]time.Duration{})
	d = decode(t, runPerf(ctx5t(t), Check{Target: px, Config: map[string]any{"mode": "voice", "seconds": float64(2), "max_loss_pct": float64(90)}}))
	if fwd, ret := d["loss_fwd_pct"].(float64), d["loss_ret_pct"].(float64); fwd > 3 || math.Abs(ret-25) > 5 {
		t.Errorf("all the loss was on the way back: forward %v, back %v", fwd, ret)
	}
}

func TestVoiceJitterIsTheSmoothedChangeBetweenPackets(t *testing.T) {
	addr := startResponder(t, "")
	// the delay alternates between 10 ms and 30 ms, so every packet differs from the one before by 20 ms: the smoothed estimate settles on 20
	px := directionalProxy(t, addr, 0, 0, [2]time.Duration{10 * time.Millisecond, 30 * time.Millisecond})
	d := decode(t, runPerf(ctx5t(t), Check{Target: px, Config: map[string]any{"mode": "voice", "seconds": float64(3), "max_loss_pct": float64(90)}}))
	if j := d["jitter_ms"].(float64); j < 17 || j > 22 {
		t.Errorf("a 20 ms alternation reads as %v ms of jitter", j)
	}
}

// slowNameResolver makes the default resolver answer "slow.test" with 127.0.0.1 after the given pause, through a local DNS server.
func slowNameResolver(t *testing.T, pause time.Duration) {
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil || n < 12 {
				return
			}
			go func(buf []byte, n int, from net.Addr) {
				time.Sleep(pause)
				end := 12
				for end < n && buf[end] != 0 {
					end += int(buf[end]) + 1
				}
				end += 5
				q := append([]byte(nil), buf[:end]...)
				q[2], q[3] = 0x81, 0x80
				q[6], q[7], q[8], q[9], q[10], q[11] = 0, 1, 0, 0, 0, 0
				qtype := buf[end-4 : end-2]
				if qtype[0] == 0 && qtype[1] == 1 { // A: answer; AAAA and others: an empty answer
					q = append(q, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1)
				} else {
					q[6], q[7] = 0, 0
				}
				_, _ = udp.WriteTo(q, from)
			}(append([]byte(nil), buf[:n]...), n, from)
		}
	}()
	old := net.DefaultResolver
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "udp", udp.LocalAddr().String())
	}}
	t.Cleanup(func() { net.DefaultResolver = old; udp.Close() })
}

func TestTCPConnectDoesNotIncludeTheNameLookup(t *testing.T) {
	slowNameResolver(t, 300*time.Millisecond)
	ln := listen(t)
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	o := runTCP(ctx5(t), Check{Type: "tcp", Target: "slow.test:" + port})
	if o.Result.Status != "passed" {
		t.Fatalf("%q", o.Result.Error)
	}
	within(t, "connect (a local handshake: the 300 ms was the name lookup)", o.Result.Steps["connect"], 0, 60)
	within(t, "dns (the lookup took 300 ms)", o.Result.Steps["dns"], 290, 420)
}

type fakeConn struct {
	net.Conn
	closed atomic.Bool
}

func (c *fakeConn) Close() error { c.closed.Store(true); return nil }

var (
	v4 = net.IPAddr{IP: net.ParseIP("192.0.2.1")}
	v6 = net.IPAddr{IP: net.ParseIP("2001:db8::1")}
)

func TestDialFallsThroughAtOnceWhenTheFirstFamilyRefuses(t *testing.T) {
	good := &fakeConn{}
	start := time.Now()
	c, err := dialAddrsWith(ctx5(t), []net.IPAddr{v4, v6}, func(ctx context.Context, a net.IPAddr) (net.Conn, error) {
		if a.IP.To4() != nil {
			return nil, &net.OpError{Op: "dial", Err: context.DeadlineExceeded}
		}
		return good, nil
	})
	if err != nil || c != good {
		t.Fatalf("%v %v", c, err)
	}
	if time.Since(start) > 100*time.Millisecond {
		t.Errorf("a refusal should not wait for the fallback delay: %v", time.Since(start))
	}
}

func TestDialFallbackStartsAfterTheDelayAndLateConnectionsAreClosed(t *testing.T) {
	slow := &fakeConn{}
	fast := &fakeConn{}
	start := time.Now()
	c, err := dialAddrsWith(ctx5(t), []net.IPAddr{v4, v6}, func(ctx context.Context, a net.IPAddr) (net.Conn, error) {
		if a.IP.To4() != nil { // the first family answers, but only after 700 ms, and does not stop when told to
			time.Sleep(700 * time.Millisecond)
			return slow, nil
		}
		return fast, nil
	})
	took := time.Since(start)
	if err != nil || c != fast {
		t.Fatalf("the second family answers at once once it starts: %v %v", c, err)
	}
	if took < fallbackDelay-30*time.Millisecond || took > fallbackDelay+200*time.Millisecond {
		t.Errorf("the other family should start after %v, the connection came after %v", fallbackDelay, took)
	}
	time.Sleep(900 * time.Millisecond)
	if !slow.closed.Load() {
		t.Error("the connection that arrived after another had won must be closed, not leaked")
	}
}

func TestDialSameFamilyAddressesAreTriedInOrder(t *testing.T) {
	var tried []string
	good := &fakeConn{}
	c, err := dialAddrsWith(ctx5(t), []net.IPAddr{{IP: net.ParseIP("192.0.2.1")}, {IP: net.ParseIP("192.0.2.2")}, {IP: net.ParseIP("192.0.2.3")}}, func(ctx context.Context, a net.IPAddr) (net.Conn, error) {
		tried = append(tried, a.String())
		if a.String() == "192.0.2.3" {
			return good, nil
		}
		return nil, &net.OpError{Op: "dial", Err: context.DeadlineExceeded}
	})
	if err != nil || c != good || strings.Join(tried, ",") != "192.0.2.1,192.0.2.2,192.0.2.3" {
		t.Fatalf("%v %v %v", tried, c, err)
	}
}

func TestDialReportsTheFirstErrorWhenEveryAddressFails(t *testing.T) {
	boom := &net.OpError{Op: "dial", Err: context.DeadlineExceeded}
	_, err := dialAddrsWith(ctx5(t), []net.IPAddr{v4, v6}, func(ctx context.Context, a net.IPAddr) (net.Conn, error) { return nil, boom })
	if err != boom {
		t.Fatalf("%v", err)
	}
}

func TestDialTimedWithAnAddressInNumbersHasNoLookup(t *testing.T) {
	ln := listen(t)
	var d net.Dialer
	c, di, err := dialTimed(ctx5(t), &d, "tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	if di.Looked {
		t.Error("an address given as numbers needs no lookup")
	}
}

func TestADNSFailureIsReportedAsTheLookupFailing(t *testing.T) {
	old := net.DefaultResolver
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return nil, &net.OpError{Op: "dial", Err: context.DeadlineExceeded}
	}}
	defer func() { net.DefaultResolver = old }()
	o := runTCP(ctx5(t), Check{Type: "tcp", Target: "nowhere.test:9"})
	if o.Result.Status != "failed" || !strings.Contains(string(o.Result.Data), `"failed_phase":"dns"`) {
		t.Fatalf("%q %s", o.Result.Error, o.Result.Data)
	}
}

// The same server measured by an independent tool: curl's timers, converted to the phases the check reports.
func TestHTTPPhasesAgreeWithCurl(t *testing.T) {
	curl, err := exec.LookPath("curl")
	if err != nil {
		t.Skip("curl is not installed")
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(250 * time.Millisecond)
		w.WriteHeader(200)
		_, _ = w.Write([]byte(strings.Repeat("a", 1000)))
		w.(http.Flusher).Flush()
		time.Sleep(250 * time.Millisecond)
		_, _ = w.Write([]byte("end"))
	}))
	srv.Listener = slowAccept{srv.Listener, 150 * time.Millisecond}
	srv.StartTLS()
	defer srv.Close()
	b, err := exec.Command(curl, "-sk", "--noproxy", "*", "-o", "/dev/null", "-w", "%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}", srv.URL).Output()
	if err != nil {
		t.Skipf("curl failed: %v", err)
	}
	var lookup, connect, app, first, total float64
	if _, err := fmt.Sscanf(string(b), "%f %f %f %f %f", &lookup, &connect, &app, &first, &total); err != nil {
		t.Fatalf("%q: %v", b, err)
	}
	ms := func(s float64) int64 { return int64(s * 1000) }
	want := map[string]int64{"connect": ms(connect - lookup), "tls": ms(app - connect), "wait": ms(first - app), "download": ms(total - first)}
	out, _ := runDirect(t, srv.URL, 10*time.Second, map[string]any{"insecure_tls": true})
	for k, w := range want {
		if d := out.Result.Steps[k] - w; d < -40 || d > 40 {
			t.Errorf("%s: the check says %d ms, curl says %d ms", k, out.Result.Steps[k], w)
		}
	}
}

// dig's "Query time" against the same slow DNS server.
func TestDNSTimingAgreesWithDig(t *testing.T) {
	dig, err := exec.LookPath("dig")
	if err != nil {
		t.Skip("dig is not installed")
	}
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil || n < 12 {
				return
			}
			time.Sleep(200 * time.Millisecond)
			end := 12
			for end < n && buf[end] != 0 {
				end += int(buf[end]) + 1
			}
			end += 5
			q := append([]byte(nil), buf[:end]...)
			q[2], q[3] = 0x81, 0x80
			q[6], q[7], q[8], q[9], q[10], q[11] = 0, 1, 0, 0, 0, 0
			q = append(q, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 7)
			_, _ = udp.WriteTo(q, from)
		}
	}()
	_, port, _ := net.SplitHostPort(udp.LocalAddr().String())
	b, err := exec.Command(dig, "@127.0.0.1", "-p", port, "example.test", "+tries=1", "+time=3", "+noedns").CombinedOutput()
	if err != nil {
		t.Skipf("dig failed: %v %s", err, b)
	}
	m := regexp.MustCompile(`Query time: (\d+) msec`).FindStringSubmatch(string(b))
	if m == nil {
		t.Skipf("no query time in dig's output: %s", b)
	}
	digMs, _ := strconv.Atoi(m[1])
	o := runDNS(ctx5(t), Check{Type: "dns", Target: "example.test", Config: map[string]any{"server": udp.LocalAddr().String()}})
	if d := o.Result.DurationMs - int64(digMs); d < -40 || d > 40 {
		t.Errorf("the check says %d ms, dig says %d ms", o.Result.DurationMs, digMs)
	}
}

func TestSMTPStepsMatchTheDelaysOfTheBannerAndTheEHLO(t *testing.T) {
	ln := listen(t)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				time.Sleep(250 * time.Millisecond) // the greeting
				_, _ = c.Write([]byte("220 test ESMTP\r\n"))
				buf := make([]byte, 512)
				for {
					n, err := c.Read(buf)
					if err != nil {
						return
					}
					line := strings.ToUpper(strings.TrimSpace(string(buf[:n])))
					switch {
					case strings.HasPrefix(line, "EHLO"):
						time.Sleep(150 * time.Millisecond)
						_, _ = c.Write([]byte("250 test\r\n"))
					case strings.HasPrefix(line, "QUIT"):
						_, _ = c.Write([]byte("221 bye\r\n"))
						return
					default:
						_, _ = c.Write([]byte("250 ok\r\n"))
					}
				}
			}(c)
		}
	}()
	o := runSMTP(ctx5(t), Check{Type: "smtp", Target: ln.Addr().String(), Config: map[string]any{}})
	if o.Result.Status != "passed" {
		t.Fatalf("%q", o.Result.Error)
	}
	within(t, "banner (the greeting came after 250 ms)", o.Result.Steps["banner"], 240, 330)
	within(t, "ehlo (the answer came after 150 ms)", o.Result.Steps["ehlo"], 140, 230)
	within(t, "connect (a local handshake)", o.Result.Steps["connect"], 0, 40)
}
