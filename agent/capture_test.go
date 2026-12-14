package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
	"os"
	"testing"
	"time"
)

var (
	capMe   = netip.MustParseAddr("10.0.0.2")
	capHost = netip.MustParseAddr("203.0.113.9")
)

// tcpPkt builds an IPv4 TCP packet with no options and n bytes of data.
func tcpPkt(src, dst netip.Addr, sport, dport uint16, seq uint32, flags byte, n int) ([]byte, int) {
	b := make([]byte, 40)
	b[0] = 0x45
	b[9] = 6
	s, d := src.As4(), dst.As4()
	copy(b[12:], s[:])
	copy(b[16:], d[:])
	binary.BigEndian.PutUint16(b[20:], sport)
	binary.BigEndian.PutUint16(b[22:], dport)
	binary.BigEndian.PutUint32(b[24:], seq)
	b[32] = 5 << 4
	b[33] = flags
	return b, 40 + n
}

func feed(c *capture, out bool, flags byte, seq uint32, n int) {
	var p []byte
	var w int
	if out {
		p, w = tcpPkt(capMe, capHost, 40000, 443, seq, flags, n)
	} else {
		p, w = tcpPkt(capHost, capMe, 443, 40000, seq, flags, n)
	}
	c.add(time.Unix(1, 0), p, w, out)
}

func TestCaptureVerdicts(t *testing.T) {
	ips := []netip.Addr{capHost}
	cases := []struct {
		name string
		run  func(c *capture)
		want string
	}{
		{"nothing", func(c *capture) {}, "No packets"},
		{"unanswered", func(c *capture) {
			feed(c, true, tcpSYN, 1, 0)
			feed(c, true, tcpSYN, 1, 0)
			feed(c, true, tcpSYN, 1, 0)
		}, "nothing answered"},
		{"refused", func(c *capture) {
			feed(c, true, tcpSYN, 1, 0)
			feed(c, false, tcpRST|tcpACK, 0, 0)
		}, "refused the connection"},
		{"reset", func(c *capture) {
			feed(c, true, tcpSYN, 1, 0)
			feed(c, false, tcpSYN|tcpACK, 5, 0)
			feed(c, false, tcpRST, 6, 0)
		}, "reset a connection that was already open"},
		{"lossy", func(c *capture) {
			feed(c, true, tcpSYN, 1, 0)
			feed(c, false, tcpSYN|tcpACK, 5, 0)
			for i := 0; i < 4; i++ {
				feed(c, true, tcpACK, 2, 100)
			}
		}, "sent again"},
		{"fine", func(c *capture) {
			feed(c, true, tcpSYN, 1, 0)
			feed(c, false, tcpSYN|tcpACK, 5, 0)
			feed(c, true, tcpACK, 2, 100)
		}, "above the network"},
	}
	for _, tc := range cases {
		c := newCapture(ips)
		tc.run(c)
		s := summarize(c.packets(), ips)
		if !bytes.Contains([]byte(s.Verdict), []byte(tc.want)) {
			t.Errorf("%s: verdict %q lacks %q", tc.name, s.Verdict, tc.want)
		}
	}
}

func TestCaptureKeepsOnlyWatchedHostsAndTheNewest(t *testing.T) {
	c := newCapture([]netip.Addr{capHost})
	other, w := tcpPkt(capMe, netip.MustParseAddr("198.51.100.1"), 1, 2, 1, tcpSYN, 0)
	c.add(time.Now(), other, w, true)
	for i := 0; i < capMax+10; i++ {
		feed(c, true, tcpACK, uint32(i), 0)
	}
	pk := c.packets()
	if len(pk) != capMax {
		t.Fatalf("kept %d, want %d", len(pk), capMax)
	}
	if got := binary.BigEndian.Uint32(pk[0].data[24:]); got != 10 {
		t.Errorf("oldest kept has seq %d, want 10", got)
	}
	if got := binary.BigEndian.Uint32(pk[len(pk)-1].data[24:]); got != capMax+9 {
		t.Errorf("newest has seq %d", got)
	}
}

func TestCaptureNeverKeepsPayload(t *testing.T) {
	c := newCapture([]netip.Addr{capHost})
	p, _ := tcpPkt(capMe, capHost, 1, 2, 1, tcpACK, 0)
	p = append(p, bytes.Repeat([]byte("secret"), 100)...)
	c.add(time.Now(), p, len(p), true)
	if n := len(c.packets()[0].data); n > capSnap {
		t.Errorf("kept %d bytes, more than the %d of headers", n, capSnap)
	}
}

func TestWritePcap(t *testing.T) {
	c := newCapture([]netip.Addr{capHost})
	feed(c, true, tcpSYN, 1, 0)
	var b bytes.Buffer
	if err := writePcap(&b, c.packets()); err != nil {
		t.Fatal(err)
	}
	h := b.Bytes()
	if len(h) < 24+16+40 {
		t.Fatalf("short file: %d", len(h))
	}
	magic := binary.LittleEndian.Uint32(h)
	if magic != 0xa1b2c3d4 {
		t.Errorf("magic %x", magic)
	}
	if lt := binary.LittleEndian.Uint32(h[20:]); lt != 101 {
		t.Errorf("link type %d, want 101 (raw IP)", lt)
	}
}

func TestCaptureHosts(t *testing.T) {
	lookup := func(h string) ([]netip.Addr, error) {
		if h == "bad.example" {
			return nil, errors.New("no such host")
		}
		return []netip.Addr{capHost}, nil
	}
	if got := captureHosts("https://app.example.com:8443/x", lookup); len(got) != 1 || got[0] != capHost {
		t.Errorf("url: %v", got)
	}
	if got := captureHosts("10.1.2.3", lookup); len(got) != 1 || got[0].String() != "10.1.2.3" {
		t.Errorf("literal: %v", got)
	}
	if got := captureHosts("bad.example", lookup); len(got) != 0 {
		t.Errorf("unresolved: %v", got)
	}
}

func tarNames(t *testing.T, path string) map[string]string {
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	out := map[string]string{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return out
		}
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(tr)
		out[h.Name] = string(b)
	}
}

func TestAddToTarGz(t *testing.T) {
	p, err := addToTarGz("", "capture.pcap", []byte("one"))
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(p)
	p2, err := addToTarGz(p, "other.txt", []byte("two"))
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(p2)
	got := tarNames(t, p2)
	if got["capture.pcap"] != "one" || got["other.txt"] != "two" {
		t.Errorf("archive holds %v", got)
	}
}

func TestCaptureRunFinish(t *testing.T) {
	ips := []netip.Addr{capHost}
	mk := func() *captureRun {
		c := newCapture(ips)
		feed(c, true, tcpSYN, 1, 0)
		return &captureRun{c: c, ips: ips}
	}
	// a pass leaves the evidence alone
	res := Result{Status: "passed"}
	if got := mk().finish(&res, ""); got != "" || res.Data != nil {
		t.Errorf("passed run changed: %q %s", got, res.Data)
	}
	// a failure gets the file and the sentence, next to what the data already held
	res = Result{Status: "failed", Data: json.RawMessage(`{"a":1}`)}
	path := mk().finish(&res, "")
	defer os.Remove(path)
	if path == "" || tarNames(t, path)["capture.pcap"] == "" {
		t.Fatalf("no capture.pcap in %q", path)
	}
	var d map[string]any
	_ = json.Unmarshal(res.Data, &d)
	if d["a"] != float64(1) || d["capture"] == nil {
		t.Errorf("data %s", res.Data)
	}
	// no capture attempted: nothing happens
	var none *captureRun
	if got := none.finish(&res, "x"); got != "x" {
		t.Errorf("nil run: %q", got)
	}
	// a capture that could not start says why
	res = Result{Status: "failed"}
	(&captureRun{note: capNote("needs root")}).finish(&res, "")
	if !bytes.Contains(res.Data, []byte("needs root")) {
		t.Errorf("reason lost: %s", res.Data)
	}
}
