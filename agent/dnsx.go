package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// DNS with the wire format written out here: an iterative trace from the root servers (every
// delegation, every authoritative
// server, and whether they agree) and a DNSSEC check (is the zone signed, did the resolver validate
// it, when do the signatures expire).

const (
	dnsA, dnsNS, dnsCNAME, dnsSOA, dnsMX, dnsTXT, dnsAAAA  = 1, 2, 5, 6, 15, 16, 28
	dnsPTR, dnsANY, dnsNSEC                                = 12, 255, 47
	dnsOPT, dnsDS, dnsRRSIG, dnsDNSKEY                     = 41, 43, 46, 48
	flagQR, flagAA, flagTC, flagRD, flagRA, flagAD, flagCD = 0x8000, 0x0400, 0x0200, 0x0100, 0x0080, 0x0020, 0x0010
)

var dnsTypes = map[string]uint16{"A": dnsA, "NS": dnsNS, "CNAME": dnsCNAME, "SOA": dnsSOA, "MX": dnsMX, "TXT": dnsTXT, "AAAA": dnsAAAA, "DS": dnsDS, "DNSKEY": dnsDNSKEY, "RRSIG": dnsRRSIG, "PTR": dnsPTR, "ANY": dnsANY, "NSEC": dnsNSEC}

var rootServers = []string{"198.41.0.4", "170.247.170.2", "192.33.4.12", "199.7.91.13", "192.203.230.10", "192.5.5.241", "192.112.36.4", "198.97.190.53", "192.36.148.17", "192.58.128.30", "193.0.14.129", "199.7.83.42", "202.12.27.33"}

type dnsRR struct {
	Name   string
	Type   uint16
	TTL    uint32
	Text   string // rendered rdata
	Target string // NS/CNAME/MX host
	// RRSIG
	Covered  uint16
	Alg      uint8
	KeyTag   uint16
	Expires  time.Time
	Signer   string
	Original uint32
	// What a signature check needs: the data as it goes into a signature (names in lower case and
	// not compressed), and for a signature the parts of it.
	Rdata     []byte
	Labels    uint8
	Inception time.Time
	SigRdata  []byte // the signature's own fields, up to but not including the signature
	Sig       []byte
}

type dnsMsg struct {
	ID    uint16
	Flags uint16
	Rcode int
	An    []dnsRR
	Ns    []dnsRR
	Ar    []dnsRR
}

func packName(name string) ([]byte, error) {
	name = strings.TrimSuffix(name, ".")
	if name == "" {
		return []byte{0}, nil
	}
	var out []byte
	for _, l := range strings.Split(name, ".") {
		if l == "" || len(l) > 63 {
			return nil, fmt.Errorf("bad DNS name %q", name)
		}
		out = append(append(out, byte(len(l))), l...)
	}
	return append(out, 0), nil
}

// buildQueryClass is buildQuery for a class other than IN (CH, for a server's own diagnostic records).
func buildQueryClass(name string, qtype, class uint16, flags uint16, dnssec bool) ([]byte, uint16, error) {
	idb := make([]byte, 2)
	_, _ = rand.Read(idb)
	id := binary.BigEndian.Uint16(idb)
	qn, err := packName(name)
	if err != nil {
		return nil, 0, err
	}
	h := make([]byte, 12)
	binary.BigEndian.PutUint16(h[0:], id)
	binary.BigEndian.PutUint16(h[2:], flags)
	binary.BigEndian.PutUint16(h[4:], 1)
	binary.BigEndian.PutUint16(h[10:], 1) // one additional record: EDNS0
	q := append(qn, 0, 0, 0, 0)
	binary.BigEndian.PutUint16(q[len(qn):], qtype)
	binary.BigEndian.PutUint16(q[len(qn)+2:], class)
	opt := []byte{0, 0, dnsOPT, 0x10, 0x00, 0, 0, 0, 0, 0, 0}
	if dnssec {
		opt[7] = 0x80 // the DO bit: send me the signatures
	}
	return append(append(h, q...), opt...), id, nil
}

func readName(msg []byte, off int) (string, int, error) {
	var parts []string
	jumped, end := false, 0
	for hops := 0; hops < 128; hops++ {
		if off >= len(msg) {
			return "", 0, errors.New("truncated DNS name")
		}
		l := int(msg[off])
		switch {
		case l == 0:
			if !jumped {
				end = off + 1
			}
			return strings.Join(parts, ".") + ".", end, nil
		case l&0xC0 == 0xC0:
			if off+1 >= len(msg) {
				return "", 0, errors.New("truncated DNS pointer")
			}
			ptr := int(binary.BigEndian.Uint16(msg[off:]) & 0x3FFF)
			if !jumped {
				end = off + 2
			}
			jumped, off = true, ptr
		default:
			if off+1+l > len(msg) {
				return "", 0, errors.New("truncated DNS label")
			}
			parts = append(parts, string(msg[off+1:off+1+l]))
			off += 1 + l
		}
	}
	return "", 0, errors.New("DNS name loop")
}

func parseRRs(msg []byte, off, n int) ([]dnsRR, int, error) {
	var out []dnsRR
	for i := 0; i < n; i++ {
		name, o, err := readName(msg, off)
		if err != nil {
			return nil, 0, err
		}
		if o+10 > len(msg) {
			return nil, 0, errors.New("truncated DNS record")
		}
		rr := dnsRR{Name: strings.ToLower(name), Type: binary.BigEndian.Uint16(msg[o:]), TTL: binary.BigEndian.Uint32(msg[o+4:])}
		rdlen := int(binary.BigEndian.Uint16(msg[o+8:]))
		rd := o + 10
		if rd+rdlen > len(msg) {
			return nil, 0, errors.New("truncated DNS rdata")
		}
		data := msg[rd : rd+rdlen]
		switch rr.Type {
		case dnsA:
			if len(data) == 4 {
				rr.Text = net.IP(data).String()
			}
		case dnsAAAA:
			if len(data) == 16 {
				rr.Text = net.IP(data).String()
			}
		case dnsNS, dnsCNAME, dnsPTR, dnsNSEC:
			t, _, err := readName(msg, rd)
			if err != nil {
				return nil, 0, err
			}
			rr.Target, rr.Text = strings.ToLower(t), strings.ToLower(t)
		case dnsMX:
			if len(data) > 2 {
				t, _, err := readName(msg, rd+2)
				if err != nil {
					return nil, 0, err
				}
				rr.Target = strings.ToLower(t)
				rr.Text = fmt.Sprintf("%d %s", binary.BigEndian.Uint16(data), rr.Target)
			}
		case dnsTXT:
			var parts []string
			for p := 0; p < len(data); {
				l := int(data[p])
				if p+1+l > len(data) {
					break
				}
				parts = append(parts, string(data[p+1:p+1+l]))
				p += 1 + l
			}
			rr.Text = strings.Join(parts, "")
		case dnsSOA:
			if _, e1, err := readName(msg, rd); err == nil {
				if _, e2, err := readName(msg, e1); err == nil && e2+4 <= len(msg) {
					rr.Text = "serial " + strconv.FormatUint(uint64(binary.BigEndian.Uint32(msg[e2:])), 10)
				}
			}
		case dnsRRSIG:
			if len(data) >= 18 {
				rr.Covered = binary.BigEndian.Uint16(data)
				rr.Alg = data[2]
				rr.Original = binary.BigEndian.Uint32(data[4:])
				rr.Expires = time.Unix(int64(binary.BigEndian.Uint32(data[8:])), 0).UTC()
				rr.KeyTag = binary.BigEndian.Uint16(data[16:])
				rr.Labels = data[3]
				rr.Inception = time.Unix(int64(binary.BigEndian.Uint32(data[12:])), 0).UTC()
				if s, e, err := readName(msg, rd+18); err == nil {
					rr.Signer = strings.ToLower(s)
					if w, err := packName(rr.Signer); err == nil && e-(rd+18) == len(w) && e <= rd+rdlen {
						rr.SigRdata = append(append([]byte(nil), data[:18]...), w...)
						rr.Sig = append([]byte(nil), msg[e:rd+rdlen]...)
					}
				}
				rr.Text = fmt.Sprintf("covers %d, alg %d, key %d, expires %s", rr.Covered, rr.Alg, rr.KeyTag, rr.Expires.Format("2006-01-02"))
			}
		case dnsDS:
			if len(data) >= 4 {
				rr.KeyTag, rr.Alg = binary.BigEndian.Uint16(data), data[2]
				rr.Text = fmt.Sprintf("key %d alg %d digest type %d", rr.KeyTag, rr.Alg, data[3])
			}
		case dnsDNSKEY:
			if len(data) >= 4 {
				rr.Alg = data[3]
				rr.Text = fmt.Sprintf("flags %d alg %d", binary.BigEndian.Uint16(data), rr.Alg)
			}
		}
		rr.Rdata = canonicalRdata(msg, rr.Type, rd, rdlen)
		out = append(out, rr)
		off = rd + rdlen
	}
	return out, off, nil
}

func parseDNS(buf []byte, wantID uint16) (*dnsMsg, error) {
	if len(buf) < 12 {
		return nil, errors.New("short DNS reply")
	}
	if binary.BigEndian.Uint16(buf) != wantID {
		return nil, errors.New("reply to a different query")
	}
	m := &dnsMsg{ID: wantID, Flags: binary.BigEndian.Uint16(buf[2:])}
	m.Rcode = int(m.Flags & 0xF)
	qd, an, ns, ar := int(binary.BigEndian.Uint16(buf[4:])), int(binary.BigEndian.Uint16(buf[6:])), int(binary.BigEndian.Uint16(buf[8:])), int(binary.BigEndian.Uint16(buf[10:]))
	off := 12
	for i := 0; i < qd; i++ {
		_, o, err := readName(buf, off)
		if err != nil {
			return nil, err
		}
		off = o + 4
	}
	var err error
	if m.An, off, err = parseRRs(buf, off, an); err != nil {
		return nil, err
	}
	if m.Ns, off, err = parseRRs(buf, off, ns); err != nil {
		return nil, err
	}
	if m.Ar, _, err = parseRRs(buf, off, ar); err != nil {
		return nil, err
	}
	return m, nil
}

// dnsOpts are the choices a plain lookup can make about how it asks.
type dnsOpts struct {
	Class uint16 // 1 (IN) when zero
	TCP   bool   // ask over TCP from the start instead of retrying there when an answer is cut short
}

// dnsQuery asks one server (host:port) over UDP and retries over TCP when the answer is truncated.
func dnsQuery(ctx context.Context, server, name string, qtype uint16, flags uint16, dnssec bool) (*dnsMsg, time.Duration, error) {
	return dnsQueryOpts(ctx, server, name, qtype, flags, dnssec, dnsOpts{})
}

func dnsQueryOpts(ctx context.Context, server, name string, qtype uint16, flags uint16, dnssec bool, o dnsOpts) (*dnsMsg, time.Duration, error) {
	class := o.Class
	if class == 0 {
		class = 1
	}
	q, id, err := buildQueryClass(name, qtype, class, flags, dnssec)
	if err != nil {
		return nil, 0, err
	}
	var d net.Dialer
	start := time.Now()
	deadline := time.Now().Add(3 * time.Second)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	if o.TCP {
		m, err := tcpExchange(ctx, &d, server, q, id, deadline.Add(2*time.Second))
		if err != nil {
			return nil, 0, fmt.Errorf("no answer from %s over TCP: %w", server, err)
		}
		return m, time.Since(start), nil
	}
	conn, err := d.DialContext(ctx, "udp", server)
	if err != nil {
		return nil, 0, err
	}
	defer conn.Close()
	var m *dnsMsg
	for try := 0; try < 2; try++ {
		_ = conn.SetDeadline(deadline)
		if _, err = conn.Write(q); err != nil {
			return nil, 0, err
		}
		buf := make([]byte, 4096)
		n, rerr := conn.Read(buf)
		if rerr != nil {
			err = rerr
			continue
		}
		if m, err = parseDNS(buf[:n], id); err != nil {
			continue
		}
		break
	}
	if m == nil {
		if err == nil {
			err = errors.New("no answer")
		}
		return nil, 0, fmt.Errorf("no answer from %s: %w", server, err)
	}
	if m.Flags&flagTC != 0 {
		if m2, err := tcpExchange(ctx, &d, server, q, id, deadline.Add(2*time.Second)); err == nil {
			m = m2
		}
	}
	return m, time.Since(start), nil
}

func tcpExchange(ctx context.Context, d *net.Dialer, server string, q []byte, id uint16, deadline time.Time) (*dnsMsg, error) {
	tc, err := d.DialContext(ctx, "tcp", server)
	if err != nil {
		return nil, err
	}
	defer tc.Close()
	_ = tc.SetDeadline(deadline)
	framed := append([]byte{byte(len(q) >> 8), byte(len(q))}, q...)
	if _, err := tc.Write(framed); err != nil {
		return nil, err
	}
	lb := make([]byte, 2)
	if _, err := readFull(tc, lb); err != nil {
		return nil, err
	}
	body := make([]byte, int(binary.BigEndian.Uint16(lb)))
	if _, err := readFull(tc, body); err != nil {
		return nil, err
	}
	return parseDNS(body, id)
}

func readFull(c net.Conn, b []byte) (int, error) {
	n := 0
	for n < len(b) {
		k, err := c.Read(b[n:])
		n += k
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// ---- trace ----

type traceHop struct {
	Zone   string   `json:"zone"`
	Server string   `json:"server"`
	Ms     int64    `json:"ms"`
	Result string   `json:"result"`
	NS     []string `json:"ns,omitempty"`
}

type nsAnswer struct {
	Server  string   `json:"server"`
	Host    string   `json:"host"`
	Ms      int64    `json:"ms"`
	Answers []string `json:"answers"`
	Error   string   `json:"error,omitempty"`
	Serial  string   `json:"serial,omitempty"`
}

func rrTexts(rrs []dnsRR, name string, qtype uint16) []string {
	var out []string
	for _, r := range rrs {
		if r.Type == qtype && (name == "" || r.Name == name) {
			out = append(out, r.Text)
		}
	}
	sort.Strings(out)
	return out
}

// traceName resolves name from the roots down. It returns the hops, the final answers, the
// delegation's authoritative servers and the zone they serve.
func traceName(ctx context.Context, name string, qtype uint16, roots []string, port string, depth int) (hops []traceHop, answers []string, auth map[string]string, zone string, err error) {
	name = strings.ToLower(strings.TrimSuffix(name, ".")) + "."
	servers := append([]string(nil), roots...)
	zone = "."
	for step := 0; step < 16; step++ {
		var m *dnsMsg
		var rtt time.Duration
		var lastErr error
		var used string
		for _, s := range servers {
			used = net.JoinHostPort(s, port)
			m, rtt, lastErr = dnsQuery(ctx, used, name, qtype, 0, false)
			if lastErr == nil && m.Rcode != 2 && m.Rcode != 5 {
				break
			}
			hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: map[bool]string{true: "no answer", false: "refused or failed (rcode " + func() string {
				if m != nil {
					return strconv.Itoa(m.Rcode)
				}
				return "?"
			}() + ")"}[lastErr != nil]})
			m = nil
		}
		if m == nil {
			return hops, nil, nil, zone, fmt.Errorf("no server for %s answered the query for %s", zone, name)
		}
		if m.Rcode == 3 {
			hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: "name does not exist (NXDOMAIN)"})
			return hops, nil, auth, zone, fmt.Errorf("%s does not exist (NXDOMAIN from %s)", strings.TrimSuffix(name, "."), strings.TrimSuffix(zone, "."))
		}
		for _, rr := range m.An {
			if rr.Type == qtype && rr.Name == name {
				answers = append(answers, rr.Text)
			}
		}
		if len(answers) > 0 && m.Flags&flagAA == 0 {
			// An answer must come from a server that owns the zone. One that answers without saying so is a cache, a forwarder or a spoofer.
			hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: "answer without the authoritative flag"})
			return hops, nil, auth, zone, fmt.Errorf("%s answered %s %s without the authoritative flag (a non-authoritative answer)", strings.TrimSuffix(used, ":"+port), strings.TrimSuffix(name, "."), qtypeName(qtype))
		}
		if len(answers) > 0 {
			hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: fmt.Sprintf("answer: %s", strings.Join(answers, ", "))})
			sort.Strings(answers)
			return hops, answers, auth, zone, nil
		}
		if cn := firstOf(m.An, dnsCNAME, name); cn != "" { // follow an alias from the top
			hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: "alias to " + cn})
			if depth >= 5 {
				return hops, nil, nil, zone, errors.New("too many aliases")
			}
			h2, a2, au2, z2, err := traceName(ctx, cn, qtype, roots, port, depth+1)
			return append(hops, h2...), a2, au2, z2, err
		}
		// a delegation: the NS records in the authority section, with glue in the additional
		// section
		var nsHosts []string
		newZone := ""
		for _, rr := range m.Ns {
			if rr.Type == dnsNS {
				nsHosts = append(nsHosts, rr.Target)
				newZone = rr.Name
			}
		}
		if len(nsHosts) == 0 {
			hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: "no records and no delegation (lame or empty zone)"})
			return hops, nil, auth, zone, fmt.Errorf("%s has no %s record at %s", strings.TrimSuffix(name, "."), qtypeName(qtype), strings.TrimSuffix(zone, "."))
		}
		glue := map[string]string{}
		for _, rr := range m.Ar {
			if rr.Type == dnsA {
				glue[rr.Name] = rr.Text
			}
		}
		sort.Strings(nsHosts)
		auth = map[string]string{}
		var addrs []string
		for _, h := range nsHosts {
			ip := glue[h]
			if ip == "" && depth < 3 { // no glue: find the name server's own address with a full trace
				if _, a, _, _, e := traceName(ctx, h, dnsA, roots, port, depth+1); e == nil && len(a) > 0 {
					ip = a[0]
				}
			}
			if ip != "" {
				auth[h] = ip
				addrs = append(addrs, ip)
			}
		}
		hops = append(hops, traceHop{Zone: zone, Server: used, Ms: rtt.Milliseconds(), Result: "delegates " + strings.TrimSuffix(newZone, ".") + " to " + strconv.Itoa(len(nsHosts)) + " name servers", NS: nsHosts})
		if len(addrs) == 0 {
			return hops, nil, auth, newZone, fmt.Errorf("could not find an address for any name server of %s", strings.TrimSuffix(newZone, "."))
		}
		servers, zone = addrs, newZone
	}
	return hops, nil, auth, zone, errors.New("delegation chain too long")
}

// traceQueryCounts is how many queries the walk from the roots sent, and how many of those got no usable answer (a timeout, SERVFAIL or REFUSED).
func traceQueryCounts(hops []traceHop) (total, failed int) {
	for _, h := range hops {
		total++
		if h.Result == "no answer" || strings.HasPrefix(h.Result, "refused or failed") {
			failed++
		}
	}
	return
}

func firstOf(rrs []dnsRR, t uint16, name string) string {
	for _, r := range rrs {
		if r.Type == t && r.Name == name {
			return r.Target
		}
	}
	return ""
}
func qtypeName(t uint16) string {
	for k, v := range dnsTypes {
		if v == t {
			return k
		}
	}
	return strconv.Itoa(int(t))
}

func runDNSTrace(ctx context.Context, c Check) runOutput {
	rtype := strings.ToUpper(cfgString(c.Config, "record_type", "A"))
	qt, ok := dnsTypes[rtype]
	if !ok {
		return failed(fmt.Errorf("unsupported record_type %q", rtype))
	}
	roots := strings.FieldsFunc(cfgString(c.Config, "trace_roots", ""), func(r rune) bool { return r == ',' || r == ' ' })
	if len(roots) == 0 {
		roots = rootServers
	}
	port := cfgString(c.Config, "trace_port", "53")
	start := time.Now()
	hops, answers, auth, zone, err := traceName(ctx, c.Target, qt, roots, port, 0)
	data := map[string]any{"record_type": rtype, "path": hops, "answers": answers, "zone": strings.TrimSuffix(zone, ".")}
	queries, failedQ := traceQueryCounts(hops)
	data["queries"], data["failed_queries"] = queries, failedQ
	if n := len(hops); n > 0 {
		data["final_server"], data["final_ms"] = hops[n-1].Server, hops[n-1].Ms
	}
	steps := map[string]int64{"trace": ms(time.Since(start))}
	if err != nil {
		return runOutput{Result: Result{Status: "failed", Error: err.Error(), DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	}
	var problems []string
	// every authoritative server should give the same answer, and answer at all
	var nsRes []nsAnswer
	hosts := make([]string, 0, len(auth))
	for h := range auth {
		hosts = append(hosts, h)
	}
	sort.Strings(hosts)
	var ref []string
	for _, h := range hosts {
		addr := net.JoinHostPort(auth[h], port)
		m, rtt, qerr := dnsQuery(ctx, addr, strings.TrimSuffix(c.Target, ".")+".", qt, 0, false)
		r := nsAnswer{Server: addr, Host: h, Ms: rtt.Milliseconds()}
		if qerr != nil {
			r.Error = "no answer"
			problems = append(problems, fmt.Sprintf("name server %s did not answer", strings.TrimSuffix(h, ".")))
		} else {
			r.Answers = rrTexts(m.An, strings.ToLower(strings.TrimSuffix(c.Target, "."))+".", qt)
			if sm, _, e := dnsQuery(ctx, addr, zone, dnsSOA, 0, false); e == nil {
				if s := rrTexts(sm.An, "", dnsSOA); len(s) > 0 {
					r.Serial = s[0]
				}
			}
			if ref == nil {
				ref = r.Answers
			} else if strings.Join(ref, ",") != strings.Join(r.Answers, ",") {
				problems = append(problems, fmt.Sprintf("name server %s answers differently (%s)", strings.TrimSuffix(h, "."), strings.Join(r.Answers, ", ")))
			}
		}
		nsRes = append(nsRes, r)
	}
	serials := map[string]bool{}
	for _, r := range nsRes {
		if r.Serial != "" {
			serials[r.Serial] = true
		}
	}
	if len(serials) > 1 {
		problems = append(problems, "name servers have different zone serials (a transfer is lagging)")
	}
	data["name_servers"] = nsRes
	if want := cfgString(c.Config, "expect", ""); want != "" {
		found := false
		for _, a := range answers {
			found = found || strings.Contains(a, want)
		}
		if !found {
			problems = append(problems, fmt.Sprintf("no answer contains %q (got %s)", want, strings.Join(answers, ", ")))
		}
	}
	out := runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	if len(problems) > 0 {
		out.Result.Status, out.Result.Error = "failed", strings.Join(problems, "; ")
	}
	return out
}

// ---- DNSSEC ----

func systemResolver() string {
	if b, err := os.ReadFile("/etc/resolv.conf"); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			if f := strings.Fields(l); len(f) >= 2 && f[0] == "nameserver" {
				return net.JoinHostPort(f[1], "53")
			}
		}
	}
	return "8.8.8.8:53"
}

func runDNSSEC(ctx context.Context, c Check) runOutput {
	rtype := strings.ToUpper(cfgString(c.Config, "record_type", "A"))
	qt, ok := dnsTypes[rtype]
	if !ok {
		return failed(fmt.Errorf("unsupported record_type %q", rtype))
	}
	server := cfgString(c.Config, "server", "")
	if server == "" {
		server = systemResolver()
	} else if !strings.Contains(server, ":") {
		server += ":53"
	}
	name := strings.ToLower(strings.TrimSuffix(c.Target, ".")) + "."
	start := time.Now()
	m, rtt, err := dnsQuery(ctx, server, name, qt, flagRD, true)
	if err != nil {
		return failed(err)
	}
	data := map[string]any{"resolver": server, "record_type": rtype}
	steps := map[string]int64{"query": rtt.Milliseconds()}
	fail := func(msg string) runOutput {
		return runOutput{Result: Result{Status: "failed", Error: msg, DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	}
	if m.Rcode == 2 { // SERVFAIL from a validating resolver is what a broken chain looks like: ask again with checking disabled
		if m2, _, e := dnsQuery(ctx, server, name, qt, flagRD|flagCD, true); e == nil && m2.Rcode == 0 && len(m2.An) > 0 {
			data["bogus"] = true
			return fail("DNSSEC validation fails: the resolver refuses this name but answers when validation is off (bad signatures, expired keys, or a DS record that does not match)")
		}
		return fail("the resolver returned SERVFAIL")
	}
	if m.Rcode != 0 {
		return fail(fmt.Sprintf("the resolver returned rcode %d", m.Rcode))
	}
	var sigs []dnsRR
	var answers []string
	for _, r := range m.An {
		if r.Type == dnsRRSIG {
			sigs = append(sigs, r)
		} else if r.Type == qt {
			answers = append(answers, r.Text)
		}
	}
	data["answers"] = answers
	validated := m.Flags&flagAD != 0
	data["signed"], data["validated"] = len(sigs) > 0, validated
	if len(sigs) > 0 {
		soonest := sigs[0]
		for _, s := range sigs {
			if s.Expires.Before(soonest.Expires) {
				soonest = s
			}
		}
		data["signer"], data["algorithm"], data["key_tag"] = strings.TrimSuffix(soonest.Signer, "."), int(soonest.Alg), int(soonest.KeyTag)
		data["signature_expires"] = soonest.Expires.Format(time.RFC3339)
		data["days_left"] = int(time.Until(soonest.Expires).Hours() / 24)
		if signer := soonest.Signer; signer != "" {
			if ds, _, e := dnsQuery(ctx, server, signer, dnsDS, flagRD, true); e == nil {
				data["ds_in_parent"] = len(rrTexts(ds.An, "", dnsDS)) > 0
			}
		}
	}
	if len(sigs) == 0 {
		if cfgBool(c.Config, "expect_signed", true) {
			return fail("the zone is not signed (no RRSIG records)")
		}
		return runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	}
	if days := data["days_left"].(int); days < cfgInt(c.Config, "warn_days", 7) {
		if days < 0 {
			return fail(fmt.Sprintf("signatures expired %d days ago", -days))
		}
		return fail(fmt.Sprintf("signatures expire in %d days (alert below %d)", days, cfgInt(c.Config, "warn_days", 7)))
	}
	if cfgBool(c.Config, "verify_chain", false) {
		ask := func(n string, t uint16) (*dnsMsg, error) {
			r, _, err := dnsQuery(ctx, server, n, t, flagRD|flagCD, true)
			if err != nil {
				return nil, err
			}
			if r.Rcode != 0 {
				return nil, fmt.Errorf("%s for %s", rcodeName(r.Rcode), n)
			}
			return r, nil
		}
		t0 := time.Now()
		res, cerr := validateChain(ctx, ask, name, qt, time.Now())
		steps["validate"] = ms(time.Since(t0))
		switch {
		case cerr != nil && errors.Is(cerr, errUnsupported):
			data["chain_note"] = "not checked here: " + cerr.Error() // the resolver's verdict stands
		case cerr != nil:
			data["chain_valid"], data["chain_error"] = false, cerr.Error()
			return fail("the chain of trust does not validate: " + cerr.Error())
		case res.Insecure != "":
			data["chain_valid"], data["chain_insecure_at"] = false, strings.TrimSuffix(res.Insecure, ".")
			return fail(fmt.Sprintf("the chain of trust stops at %s: it has no DS record at its parent, so nothing below it is signed by a key we can trust (an absent DS is not proven here)", res.Insecure))
		default:
			data["chain_valid"] = true
			data["chain_zones"] = res.Zones
			validated = true // proven here, whatever the resolver said
			data["validated"] = true
		}
	}
	if !validated && cfgBool(c.Config, "require_validation", true) {
		return fail("the zone is signed but the resolver did not validate it (it may not be a validating resolver, or the DS record is missing)")
	}
	return runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
}

// ---- a plain lookup written out on the wire ----------------------------------

var rcodeNames = map[int]string{0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED"}

func rcodeName(c int) string {
	if n, ok := rcodeNames[c]; ok {
		return n
	}
	return "rcode " + strconv.Itoa(c)
}

// reverseName turns an address into the name its PTR record lives under (1.2.3.4 into 4.3.2.1.in-addr.arpa). Anything else is returned as it is.
func reverseName(s string) string {
	ip := net.ParseIP(strings.TrimSpace(s))
	if ip == nil {
		return s
	}
	if v4 := ip.To4(); v4 != nil {
		return fmt.Sprintf("%d.%d.%d.%d.in-addr.arpa", v4[3], v4[2], v4[1], v4[0])
	}
	const hex = "0123456789abcdef"
	var b strings.Builder
	for i := len(ip) - 1; i >= 0; i-- {
		b.WriteByte(hex[ip[i]&0xF])
		b.WriteByte('.')
		b.WriteByte(hex[ip[i]>>4])
		b.WriteByte('.')
	}
	return b.String() + "ip6.arpa"
}

// wantsWire says whether a lookup needs the resolver written out here: a choice the system resolver cannot make (the class, the transport, recursion, the record types it has no call for), or a named server, whose answer code a person wants to see.
func wantsWire(c Check, rtype string) bool {
	switch rtype {
	case "PTR", "ANY", "NSEC", "SOA", "DS", "DNSKEY", "RRSIG":
		return true
	}
	if cfgString(c.Config, "server", "") != "" {
		return true
	}
	return cfgString(c.Config, "class", "") != "" || cfgString(c.Config, "transport", "") != "" || cfgString(c.Config, "recursion", "") != ""
}

func runDNSWire(ctx context.Context, c Check, rtype string) runOutput {
	qt, ok := dnsTypes[rtype]
	if !ok {
		return failed(fmt.Errorf("unsupported record_type %q", rtype))
	}
	opts := dnsOpts{TCP: strings.EqualFold(cfgString(c.Config, "transport", "udp"), "tcp")}
	class := strings.ToUpper(cfgString(c.Config, "class", "IN"))
	recursion := cfgBool(c.Config, "recursion", true)
	if class == "CH" {
		opts.Class, qt, rtype, recursion = 3, dnsTXT, "TXT", false // a server's own records: version.bind and the like
	} else if class != "IN" {
		return failed(fmt.Errorf("unsupported class %q (use IN or CH)", class))
	}
	server := cfgString(c.Config, "server", "")
	if server == "" {
		server = systemResolver()
	} else if _, _, err := net.SplitHostPort(server); err != nil {
		server = net.JoinHostPort(strings.Trim(server, "[]"), "53")
	}
	name := strings.TrimSuffix(c.Target, ".")
	if rtype == "PTR" {
		name = reverseName(name)
	}
	flags := uint16(0)
	if recursion {
		flags = flagRD
	}
	m, rtt, err := dnsQueryOpts(ctx, server, strings.ToLower(name)+".", qt, flags, false, opts)
	if err != nil {
		out := noAnswer("DNS", server, err)
		out.Result.Data = mustJSON(map[string]any{"failed_phase": failStage(err, stageReply), "record_type": rtype, "resolver": server})
		return out
	}
	var answers []string
	for _, r := range m.An {
		switch {
		case qt == dnsANY && r.Text != "":
			answers = append(answers, qtypeName(r.Type)+" "+r.Text)
		case r.Type == qt && r.Text != "":
			answers = append(answers, r.Text)
		}
	}
	sort.Strings(answers)
	transport := "udp"
	if opts.TCP {
		transport = "tcp"
	}
	data := map[string]any{"record_type": rtype, "answers": answers, "resolver": server, "rcode": rcodeName(m.Rcode), "transport": transport, "authoritative": m.Flags&flagAA != 0, "recursion_available": m.Flags&flagRA != 0}
	out := runOutput{Result: Result{Status: "passed", DurationMs: rtt.Milliseconds(), Steps: map[string]int64{"lookup": rtt.Milliseconds()}, Data: mustJSON(data)}}
	switch {
	case m.Rcode != 0:
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("%s from %s for %s %s", rcodeName(m.Rcode), server, strings.TrimSuffix(name, "."), rtype)
	case len(answers) == 0:
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("%s has no %s record (answered by %s)", strings.TrimSuffix(name, "."), rtype, server)
	}
	if want := cfgString(c.Config, "expect", ""); want != "" && out.Result.Status == "passed" {
		found := false
		for _, a := range answers {
			if strings.Contains(a, want) {
				found = true
			}
		}
		if !found {
			out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("no answer contains %q", want)
		}
	}
	return out
}
