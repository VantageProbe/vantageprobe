package main

import (
	"context"
	"math/rand"
	"net"
	"testing"
	"time"
)

// The agent reads bytes and text it does not control: DNS and SNMP replies, the output of mtr, ping
// and the operating system's network
// tools, and UDP datagrams sent to the echo port. None of it may panic or hang whatever it
// contains. Plain `go test` runs the seeds below;
// `go test -fuzz FuzzParseDNS -fuzztime 30s` searches for more.

func FuzzParseDNS(f *testing.F) {
	f.Add([]byte{}, uint16(1))
	f.Add([]byte{0, 1, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0, 3, 'w', 'w', 'w', 0, 0, 1, 0, 1, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 1, 2, 3, 4}, uint16(1))
	f.Add([]byte{0, 1, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12}, uint16(1)) // a name that points at itself
	f.Fuzz(func(t *testing.T, msg []byte, id uint16) { _, _ = parseDNS(msg, id) })
}

func FuzzReadName(f *testing.F) {
	f.Add([]byte{3, 'a', 'b', 'c', 0}, 0)
	f.Add([]byte{0xc0, 0}, 0)
	f.Add([]byte{0xc0, 2, 0xc0, 0}, 0)
	f.Fuzz(func(t *testing.T, msg []byte, off int) {
		if off < 0 || off > len(msg) {
			return
		}
		_, _, _ = readName(msg, off)
	})
}

func FuzzParseSNMP(f *testing.F) {
	f.Add([]byte{}, int64(1))
	f.Add([]byte{0x30, 0x0c, 0x02, 0x01, 0x01, 0x04, 0x00, 0xa2, 0x05, 0x02, 0x01, 0x01, 0x30, 0x00}, int64(1))
	f.Add([]byte{0x30, 0x84, 0xff, 0xff, 0xff, 0xff}, int64(1)) // a length that claims more than exists
	f.Fuzz(func(t *testing.T, buf []byte, id int64) {
		_, _ = parseResponse(buf, id)
		_, _ = parseVar(buf)
		r := berReader{b: buf}
		for i := 0; i < 64; i++ {
			if _, _, err := r.next(); err != nil {
				break
			}
		}
	})
}

func FuzzParseMTR(f *testing.F) {
	f.Add([]byte(`{"report":{"mtr":{"dst":"x"},"hubs":[{"count":1,"host":"1.2.3.4","Loss%":0,"Snt":3,"Last":1.2,"Avg":1.3,"Best":1,"Wrst":2,"StDev":0.1}]}}`))
	f.Add([]byte(`{"report":{"hubs":[{"host":"???"}]}}`))
	f.Add([]byte(`{`))
	f.Fuzz(func(t *testing.T, raw []byte) { _, _ = parseMTR(raw) })
}

func FuzzParseText(f *testing.F) {
	for _, s := range []string{
		"", "\n", "64 bytes from 1.2.3.4: icmp_seq=1 ttl=64 time=0.5 ms\n--- x ping statistics ---\n3 packets transmitted, 3 received, 0% packet loss\nrtt min/avg/max/mdev = 0.1/0.2/0.3/0.0 ms",
		"Iface\tDestination\tGateway\tFlags\neth0\t00000000\t0101A8C0\t0003\n",
		"Connected to 1c:ed:6f:12:34:56 (on wlan0)\n\tSSID: Office\n\tfreq: 5180\n\tsignal: -62 dBm\n",
		"default via 10.0.0.1 dev eth0", "cpu  1 2 3 4 5 6 7 8 9 10", "MemTotal: 1 kB\nMemAvailable: 1 kB",
		"  1  10.0.0.1  1.2 ms  1.1 ms  1.0 ms\n  2  * * *\n",
	} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		_, _ = parsePing(s)
		_ = parseMTUProbe(s, nil)
		_ = parseSystemTrace(s)
		_ = parseProcNetRoutes(s, func(string) bool { return false })
		_ = parseNetstatRoutes(s)
		_, _ = parseWinRoutes(s)
		_ = parseIwLink(s)
		_ = parseNmcliWifi(s)
		_ = parseAirportI(s)
		_ = parseNetshWlan(s)
		_, _ = parseDarwinRoute(s)
		_ = parseWinRoute(s)
		_ = parseHardwarePorts(s)
		_ = parseTopCPU(s)
		_ = parseVMStat(s, 1)
		_, _ = parsePmset(s)
		_, _, _ = parseProcStat(s)
		_ = parseMeminfo(s)
	})
}

// Datagrams of every size and content, sent to a running responder: it must keep answering a valid
// packet afterwards.
func TestEchoResponderSurvivesGarbage(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	addr, err := ServeEchoKeys(ctx, "127.0.0.1:0", newKeySet("a-team-key"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := net.Dial("udp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	rng := rand.New(rand.NewSource(7))
	tag := keyTag("a-team-key")
	for i := 0; i < 3000; i++ {
		b := make([]byte, rng.Intn(2000))
		rng.Read(b)
		if i%3 == 0 && len(b) > 8 {
			copy(b, tag[:]) // starts like a real packet, then nonsense
		}
		_, _ = c.Write(b)
	}
	time.Sleep(200 * time.Millisecond)
	stats, err := voiceTest(ctx, addr, "a-team-key", 5, 20*time.Millisecond, 100)
	if err != nil {
		t.Fatalf("the responder stopped answering after garbage: %v", err)
	}
	if stats.Received == 0 {
		t.Fatalf("no reply to a valid packet after garbage: %+v", stats)
	}
}
