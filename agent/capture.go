package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

// Packets around a check that failed. Switched on per check (capture_on_failure): while the check runs, the headers of the packets to and from the host it
// talks to are kept in a small ring (the newest few thousand, 128 bytes of each, so headers and never the content of a connection), and when the run
// fails they are written as a capture file next to the run's other evidence, with a sentence about what they show. A run that passes throws them away.
const (
	capSnap = 128
	capMax  = 4000
)

type capPacket struct {
	at   time.Time
	data []byte // the network layer on, cut to capSnap
	orig int    // its length on the wire
	out  bool   // sent by this machine
}

type capture struct {
	mu    sync.Mutex
	ips   map[netip.Addr]bool
	ring  []capPacket
	next  int
	full  bool
	total int
}

func newCapture(ips []netip.Addr) *capture {
	c := &capture{ips: map[netip.Addr]bool{}}
	for _, ip := range ips {
		c.ips[ip.Unmap()] = true
	}
	return c
}

// capIPHeader reads the addresses and protocol of an IPv4 or IPv6 packet, and where its payload begins.
func capIPHeader(p []byte) (src, dst netip.Addr, proto byte, payload int, ok bool) {
	if len(p) < 20 {
		return
	}
	switch p[0] >> 4 {
	case 4:
		ihl := int(p[0]&0x0f) * 4
		if ihl < 20 || len(p) < ihl {
			return
		}
		src, _ = netip.AddrFromSlice(p[12:16])
		dst, _ = netip.AddrFromSlice(p[16:20])
		return src, dst, p[9], ihl, true
	case 6:
		if len(p) < 40 {
			return
		}
		src, _ = netip.AddrFromSlice(p[8:24])
		dst, _ = netip.AddrFromSlice(p[24:40])
		return src, dst, p[6], 40, true
	}
	return
}

// add keeps a packet when it is to or from one of the addresses being watched. It is cut to the headers first, and a copy is kept, since the caller reuses its buffer.
func (c *capture) add(at time.Time, p []byte, wire int, out bool) {
	src, dst, _, _, ok := capIPHeader(p)
	if !ok || (!c.ips[src.Unmap()] && !c.ips[dst.Unmap()]) {
		return
	}
	n := len(p)
	if n > capSnap {
		n = capSnap
	}
	cp := capPacket{at: at, data: append([]byte(nil), p[:n]...), orig: wire, out: out}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.total++
	if len(c.ring) < capMax {
		c.ring = append(c.ring, cp)
		return
	}
	c.ring[c.next] = cp
	c.next = (c.next + 1) % capMax
	c.full = true
}

// packets in the order they were seen.
func (c *capture) packets() []capPacket {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.full {
		return append([]capPacket(nil), c.ring...)
	}
	return append(append([]capPacket(nil), c.ring[c.next:]...), c.ring[:c.next]...)
}

// writePcap writes the packets as a classic capture file with raw IP packets (link type 101), which every tool that reads captures understands.
func writePcap(w io.Writer, pk []capPacket) error {
	h := make([]byte, 24)
	binary.LittleEndian.PutUint32(h[0:], 0xa1b2c3d4)
	binary.LittleEndian.PutUint16(h[4:], 2)
	binary.LittleEndian.PutUint16(h[6:], 4)
	binary.LittleEndian.PutUint32(h[16:], capSnap)
	binary.LittleEndian.PutUint32(h[20:], 101)
	if _, err := w.Write(h); err != nil {
		return err
	}
	for _, p := range pk {
		r := make([]byte, 16)
		binary.LittleEndian.PutUint32(r[0:], uint32(p.at.Unix()))
		binary.LittleEndian.PutUint32(r[4:], uint32(p.at.Nanosecond()/1000))
		binary.LittleEndian.PutUint32(r[8:], uint32(len(p.data)))
		binary.LittleEndian.PutUint32(r[12:], uint32(p.orig))
		if _, err := w.Write(append(r, p.data...)); err != nil {
			return err
		}
	}
	return nil
}

const (
	tcpFIN, tcpSYN, tcpRST, tcpACK = 0x01, 0x02, 0x04, 0x10
)

// capSummary is what the packets show about TCP, in numbers.
type capSummary struct {
	Packets     int    `json:"packets"`
	SynSent     int    `json:"syn_sent"`
	SynAcks     int    `json:"syn_acks"`
	ResetsIn    int    `json:"resets_received"`
	ResetsOut   int    `json:"resets_sent"`
	Retransmits int    `json:"retransmits"`
	Established int    `json:"connections_established"`
	Verdict     string `json:"verdict"`
}

type flowKey struct {
	a, b     netip.AddrPort
	seq      uint32
	syn      bool
	withData bool
}

// summarize reads the TCP in the packets. A retransmission is a segment this machine sent again with the same sequence number and data (or a SYN sent again).
func summarize(pk []capPacket, ips []netip.Addr) capSummary {
	s := capSummary{Packets: len(pk)}
	seen := map[flowKey]bool{}
	for _, p := range pk {
		src, dst, proto, off, ok := capIPHeader(p.data)
		if !ok || proto != 6 || len(p.data) < off+20 {
			continue
		}
		t := p.data[off:]
		flags := t[13]
		sp, dp := binary.BigEndian.Uint16(t[0:]), binary.BigEndian.Uint16(t[2:])
		seq := binary.BigEndian.Uint32(t[4:])
		hdr := int(t[12]>>4) * 4
		data := p.orig - (off + hdr)
		switch {
		case flags&tcpSYN != 0 && flags&tcpACK == 0 && p.out:
			s.SynSent++
		case flags&tcpSYN != 0 && flags&tcpACK != 0 && !p.out:
			s.SynAcks++
		case flags&tcpRST != 0 && !p.out:
			s.ResetsIn++
		case flags&tcpRST != 0 && p.out:
			s.ResetsOut++
		}
		if p.out && (flags&tcpSYN != 0 || data > 0) {
			k := flowKey{a: netip.AddrPortFrom(src.Unmap(), sp), b: netip.AddrPortFrom(dst.Unmap(), dp), seq: seq, syn: flags&tcpSYN != 0, withData: data > 0}
			if seen[k] {
				s.Retransmits++
			}
			seen[k] = true
		}
	}
	s.Established = s.SynAcks
	s.Verdict = capVerdict(s, ips)
	return s
}

// capVerdict is the sentence: what the packets say went wrong, or that they do not say.
func capVerdict(s capSummary, ips []netip.Addr) string {
	to := "the host"
	if len(ips) > 0 {
		to = ips[0].String()
	}
	switch {
	case s.Packets == 0:
		return fmt.Sprintf("No packets to or from %s were seen while the check ran, so it failed before anything was sent (a name that did not resolve, a refusal on this machine) or the capture could not see the traffic.", to)
	case s.SynSent > 0 && s.SynAcks == 0 && s.ResetsIn == 0:
		return fmt.Sprintf("%d connection attempt(s) to %s were sent (%d of them repeated) and nothing answered: the host is down, or a firewall or router on the way is dropping the traffic.", s.SynSent, to, s.Retransmits)
	case s.SynSent > 0 && s.SynAcks == 0 && s.ResetsIn > 0:
		return fmt.Sprintf("%s refused the connection (it answered with a reset): the host is up but nothing is listening on that port, or a firewall is rejecting it.", to)
	case s.ResetsIn > 0:
		return fmt.Sprintf("%s reset a connection that was already open (%d reset(s) received): the server or something in front of it cut it off.", to, s.ResetsIn)
	case s.Retransmits >= 3:
		return fmt.Sprintf("%d segments had to be sent again: packets are being lost between this machine and %s.", s.Retransmits, to)
	case s.SynAcks > 0:
		return fmt.Sprintf("The connection to %s was made and the packets look normal, so the failure is above the network (the application's answer, its certificate, a timeout in waiting for it).", to)
	}
	return "The packets show no sign of a network problem."
}

// capNote says why nothing was captured, in a form the run can carry.
func capNote(reason string) map[string]any {
	return map[string]any{"captured": false, "reason": reason}
}

// capData is what a run reports about its capture: the numbers and the sentence, and the name of the file that holds the packets.
func capData(s capSummary, file string, ips []netip.Addr) map[string]any {
	names := make([]string, 0, len(ips))
	for _, ip := range ips {
		names = append(names, ip.String())
	}
	sort.Strings(names)
	return map[string]any{"captured": true, "file": file, "hosts": names, "summary": s}
}

// addToTarGz writes a copy of the .tar.gz at path with one more file in it (or makes one when path is empty), and returns where the copy is. The original is removed.
func addToTarGz(path, name string, body []byte) (string, error) {
	out, err := os.CreateTemp("", "vantageprobe-artifacts-*.tar.gz")
	if err != nil {
		return "", err
	}
	gz := gzip.NewWriter(out)
	tw := tar.NewWriter(gz)
	fail := func(err error) (string, error) {
		out.Close()
		os.Remove(out.Name())
		return "", err
	}
	if path != "" {
		in, err := os.Open(path)
		if err != nil {
			return fail(err)
		}
		gr, err := gzip.NewReader(in)
		if err != nil {
			in.Close()
			return fail(err)
		}
		tr := tar.NewReader(gr)
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				in.Close()
				return fail(err)
			}
			if h.Name == name {
				continue
			}
			if err := tw.WriteHeader(h); err != nil {
				in.Close()
				return fail(err)
			}
			if _, err := io.Copy(tw, tr); err != nil {
				in.Close()
				return fail(err)
			}
		}
		in.Close()
	}
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), ModTime: time.Now()}); err != nil {
		return fail(err)
	}
	if _, err := tw.Write(body); err != nil {
		return fail(err)
	}
	if err := tw.Close(); err != nil {
		return fail(err)
	}
	if err := gz.Close(); err != nil {
		return fail(err)
	}
	if err := out.Close(); err != nil {
		return fail(err)
	}
	if path != "" {
		os.Remove(path)
	}
	return out.Name(), nil
}

// captureHosts are the addresses a check talks to: its target's host, looked up now.
func captureHosts(target string, lookup func(string) ([]netip.Addr, error)) []netip.Addr {
	h := strings.TrimSpace(target)
	if i := strings.Index(h, "://"); i >= 0 {
		h = h[i+3:]
	}
	if i := strings.IndexAny(h, "/?#"); i >= 0 {
		h = h[:i]
	}
	if i := strings.LastIndex(h, "@"); i >= 0 {
		h = h[i+1:]
	}
	if strings.HasPrefix(h, "[") {
		if i := strings.Index(h, "]"); i > 0 {
			h = h[1:i]
		}
	} else if strings.Count(h, ":") == 1 {
		h = h[:strings.Index(h, ":")]
	}
	if h == "" {
		return nil
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		return []netip.Addr{ip.Unmap()}
	}
	ips, err := lookup(h)
	if err != nil {
		return nil
	}
	if len(ips) > 8 {
		ips = ips[:8]
	}
	return ips
}

// captureRun is a capture in progress for one job.
type captureRun struct {
	c    *capture
	stop func()
	ips  []netip.Addr
	note map[string]any // why there is no capture, when there is none
}

func lookupAddrs(host string) ([]netip.Addr, error) {
	ips, err := net.LookupIP(host)
	var out []netip.Addr
	for _, ip := range ips {
		if a, ok := netip.AddrFromSlice(ip); ok {
			out = append(out, a.Unmap())
		}
	}
	return out, err
}

// beginCapture starts watching the check's host when the check asks for it.
func beginCapture(chk Check) *captureRun {
	if !cfgBool(chk.Config, "capture_on_failure", false) {
		return nil
	}
	ips := captureHosts(chk.Target, lookupAddrs)
	if len(ips) == 0 {
		return &captureRun{note: capNote("the target has no address to watch")}
	}
	c := newCapture(ips)
	stop, err := startCapture(c, ips[0])
	if err != nil {
		return &captureRun{note: capNote(err.Error())}
	}
	return &captureRun{c: c, stop: stop, ips: ips}
}

// finish ends the capture. A run that passed throws it away; one that failed keeps it as capture.pcap in the run's evidence (added to the archive the run
// already has, if it has one) and reports what the packets show. It returns where the evidence archive is now.
func (r *captureRun) finish(res *Result, artifact string) string {
	if r == nil {
		return artifact
	}
	if r.stop != nil {
		r.stop()
	}
	if res.Status == "passed" {
		return artifact
	}
	if r.c == nil {
		res.Data = withKey(res.Data, "capture", r.note)
		return artifact
	}
	pk := r.c.packets()
	var b bytes.Buffer
	if err := writePcap(&b, pk); err != nil {
		res.Data = withKey(res.Data, "capture", capNote(err.Error()))
		return artifact
	}
	path, err := addToTarGz(artifact, "capture.pcap", b.Bytes())
	if err != nil {
		res.Data = withKey(res.Data, "capture", capNote("the capture could not be saved: "+err.Error()))
		return artifact
	}
	res.Data = withKey(res.Data, "capture", capData(summarize(pk, r.ips), "capture.pcap", r.ips))
	return path
}

// withKey puts one more key in a result's data, leaving data that is not an object as it was.
func withKey(data json.RawMessage, key string, v any) json.RawMessage {
	d := map[string]any{}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &d); err != nil || d == nil {
			return data
		}
	}
	d[key] = v
	return mustJSON(d)
}
