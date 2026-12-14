package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"sort"
	"strconv"
	"strings"
	"time"
)

// SNMP v2c, enough for monitoring: GET, GETNEXT and GETBULK over UDP, with the BER encoding written
// out here (no dependency).
// Version 3 with the user-based security model is in snmpv3.go.

const (
	berInt       = 0x02
	berOctets    = 0x04
	berNull      = 0x05
	berOID       = 0x06
	berSeq       = 0x30
	berIPAddr    = 0x40
	berCounter32 = 0x41
	berGauge32   = 0x42
	berTimeTicks = 0x43
	berOpaque    = 0x44
	berCounter64 = 0x46
	berNoSuchObj = 0x80
	berNoSuchIns = 0x81
	berEndOfMib  = 0x82
	pduGet       = 0xA0
	pduGetNext   = 0xA1
	pduResponse  = 0xA2
	pduGetBulk   = 0xA5
)

type snmpVar struct {
	OID  string
	Kind byte
	Int  int64
	Uint uint64
	Raw  []byte
}

func (v snmpVar) missing() bool {
	return v.Kind == berNoSuchObj || v.Kind == berNoSuchIns || v.Kind == berEndOfMib
}
func (v snmpVar) isNumber() bool {
	switch v.Kind {
	case berInt, berCounter32, berGauge32, berTimeTicks, berCounter64:
		return true
	}
	return false
}
func (v snmpVar) num() float64 {
	if v.Kind == berInt {
		return float64(v.Int)
	}
	return float64(v.Uint)
}
func (v snmpVar) text() string {
	switch v.Kind {
	case berInt:
		return strconv.FormatInt(v.Int, 10)
	case berCounter32, berGauge32, berCounter64:
		return strconv.FormatUint(v.Uint, 10)
	case berTimeTicks:
		return (time.Duration(v.Uint) * 10 * time.Millisecond).Round(time.Second).String()
	case berOctets, berOpaque:
		for _, b := range v.Raw {
			if b < 32 && b != '\n' && b != '\r' && b != '\t' || b > 126 {
				return fmt.Sprintf("%x", v.Raw)
			}
		}
		return string(v.Raw)
	case berIPAddr:
		if len(v.Raw) == 4 {
			return net.IP(v.Raw).String()
		}
	case berOID:
		return oidString(v.Raw)
	case berNoSuchObj, berNoSuchIns:
		return "no such object"
	case berEndOfMib:
		return "end of MIB"
	}
	return ""
}

func berLen(n int) []byte {
	if n < 128 {
		return []byte{byte(n)}
	}
	var b []byte
	for x := n; x > 0; x >>= 8 {
		b = append([]byte{byte(x)}, b...)
	}
	return append([]byte{0x80 | byte(len(b))}, b...)
}

func tlv(tag byte, content []byte) []byte {
	return append(append([]byte{tag}, berLen(len(content))...), content...)
}

func berInteger(n int64) []byte {
	b := make([]byte, 8)
	binary.BigEndian.PutUint64(b, uint64(n))
	i := 0
	for i < 7 && ((b[i] == 0 && b[i+1]&0x80 == 0) || (b[i] == 0xff && b[i+1]&0x80 != 0)) {
		i++
	}
	return tlv(berInt, b[i:])
}

func encodeOID(s string) ([]byte, error) {
	parts := strings.Split(strings.Trim(s, "."), ".")
	if len(parts) < 2 {
		return nil, fmt.Errorf("bad OID %q", s)
	}
	arcs := make([]uint64, len(parts))
	for i, p := range parts {
		n, err := strconv.ParseUint(p, 10, 32)
		if err != nil {
			return nil, fmt.Errorf("bad OID %q", s)
		}
		arcs[i] = n
	}
	var out []byte
	sub := func(a uint64) {
		enc := []byte{byte(a & 0x7f)}
		for a >>= 7; a > 0; a >>= 7 {
			enc = append([]byte{byte(a&0x7f) | 0x80}, enc...)
		}
		out = append(out, enc...)
	}
	sub(arcs[0]*40 + arcs[1]) // the first two arcs share one sub-identifier, which can need several bytes when the first arc is 2
	for _, a := range arcs[2:] {
		sub(a)
	}
	return out, nil
}

func oidString(b []byte) string {
	if len(b) == 0 {
		return ""
	}
	var parts []string
	var v uint64
	first := true
	for _, c := range b {
		v = v<<7 | uint64(c&0x7f)
		if c&0x80 != 0 {
			continue
		}
		if first {
			switch {
			case v < 40:
				parts = append(parts, "0", strconv.FormatUint(v, 10))
			case v < 80:
				parts = append(parts, "1", strconv.FormatUint(v-40, 10))
			default:
				parts = append(parts, "2", strconv.FormatUint(v-80, 10))
			}
			first = false
		} else {
			parts = append(parts, strconv.FormatUint(v, 10))
		}
		v = 0
	}
	return strings.Join(parts, ".")
}

type berReader struct{ b []byte }

func (r *berReader) next() (tag byte, content []byte, err error) {
	if len(r.b) < 2 {
		return 0, nil, errors.New("truncated SNMP message")
	}
	tag = r.b[0]
	l, off := int(r.b[1]), 2
	if l&0x80 != 0 {
		n := l & 0x7f
		if n == 0 || n > 4 || len(r.b) < 2+n {
			return 0, nil, errors.New("bad SNMP length")
		}
		l = 0
		for _, c := range r.b[2 : 2+n] {
			l = l<<8 | int(c)
		}
		off = 2 + n
	}
	if l < 0 || len(r.b) < off+l {
		return 0, nil, errors.New("truncated SNMP message")
	}
	content, r.b = r.b[off:off+l], r.b[off+l:]
	return tag, content, nil
}

func decodeInt(b []byte) int64 {
	var n int64
	if len(b) > 0 && b[0]&0x80 != 0 {
		n = -1
	}
	for _, c := range b {
		n = n<<8 | int64(c)
	}
	return n
}

func decodeUint(b []byte) uint64 {
	var n uint64
	for _, c := range b {
		n = n<<8 | uint64(c)
	}
	return n
}

func parseVar(content []byte) (snmpVar, error) {
	r := &berReader{content}
	tag, oid, err := r.next()
	if err != nil || tag != berOID {
		return snmpVar{}, errors.New("bad variable binding")
	}
	vt, vc, err := r.next()
	if err != nil {
		return snmpVar{}, err
	}
	v := snmpVar{OID: oidString(oid), Kind: vt, Raw: vc}
	switch vt {
	case berInt:
		v.Int = decodeInt(vc)
	case berCounter32, berGauge32, berTimeTicks, berCounter64:
		v.Uint = decodeUint(vc)
	}
	return v, nil
}

// buildPDU encodes the protocol data unit shared by every SNMP version.
func buildPDU(pdu byte, id int64, a, b int64, oids []string) ([]byte, error) {
	var vbs []byte
	for _, o := range oids {
		eo, err := encodeOID(o)
		if err != nil {
			return nil, err
		}
		vbs = append(vbs, tlv(berSeq, append(tlv(berOID, eo), tlv(berNull, nil)...))...)
	}
	body := append(append(append(berInteger(id), berInteger(a)...), berInteger(b)...), tlv(berSeq, vbs)...)
	return tlv(pdu, body), nil
}

func buildRequest(pdu byte, community string, id int64, a, b int64, oids []string) ([]byte, error) {
	p, err := buildPDU(pdu, id, a, b, oids)
	if err != nil {
		return nil, err
	}
	msg := append(append(berInteger(1), tlv(berOctets, []byte(community))...), p...)
	return tlv(berSeq, msg), nil
}

func parseResponse(buf []byte, wantID int64) ([]snmpVar, error) {
	r := &berReader{buf}
	tag, msg, err := r.next()
	if err != nil || tag != berSeq {
		return nil, errors.New("not an SNMP message")
	}
	m := &berReader{msg}
	if _, _, err = m.next(); err != nil { // version
		return nil, err
	}
	if _, _, err = m.next(); err != nil { // community
		return nil, err
	}
	pt, pdu, err := m.next()
	if err != nil {
		return nil, errors.New("not an SNMP response")
	}
	return parsePDU(pt, pdu, wantID)
}

// parsePDU reads a response PDU into its variables, or the error status it carries.
func parsePDU(pt byte, pdu []byte, wantID int64) ([]snmpVar, error) {
	if pt != pduResponse {
		return nil, errors.New("not an SNMP response")
	}
	p := &berReader{pdu}
	_, idb, _ := p.next()
	_, es, _ := p.next()
	_, ei, _ := p.next()
	if decodeInt(idb) != wantID {
		return nil, errors.New("response to a different request")
	}
	if st := decodeInt(es); st != 0 {
		names := map[int64]string{1: "tooBig", 2: "noSuchName", 3: "badValue", 4: "readOnly", 5: "genErr", 16: "authorizationError"}
		n, ok := names[st]
		if !ok {
			n = "error " + strconv.FormatInt(st, 10)
		}
		return nil, fmt.Errorf("SNMP %s at variable %d", n, decodeInt(ei))
	}
	_, list, err := p.next()
	if err != nil {
		return nil, err
	}
	var out []snmpVar
	l := &berReader{list}
	for len(l.b) > 0 {
		_, vb, err := l.next()
		if err != nil {
			return nil, err
		}
		v, err := parseVar(vb)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

type snmpClient struct {
	conn      net.Conn
	community string
	timeout   time.Duration
	v3        *usm
}

func newSNMP(ctx context.Context, target, community string) (*snmpClient, error) {
	host, port := hostPort(target, "161")
	var d net.Dialer
	conn, err := d.DialContext(ctx, "udp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	return &snmpClient{conn: conn, community: community, timeout: 3 * time.Second}, nil
}

func (c *snmpClient) exchange(ctx context.Context, pdu byte, a, b int64, oids []string) ([]snmpVar, error) {
	idb := make([]byte, 3)
	_, _ = rand.Read(idb)
	id := int64(idb[0])<<16 | int64(idb[1])<<8 | int64(idb[2]) + 1
	var req []byte
	var err error
	if c.v3 != nil {
		if err = c.v3.ensure(ctx, c); err != nil {
			return nil, err
		}
		req, err = c.v3.request(pdu, id, a, b, oids)
	} else {
		req, err = buildRequest(pdu, c.community, id, a, b, oids)
	}
	if err != nil {
		return nil, err
	}
	var last error
	for try := 0; try < 2; try++ { // UDP drops packets: one retry before calling it a timeout
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		deadline := time.Now().Add(c.timeout)
		if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
			deadline = dl
		}
		_ = c.conn.SetDeadline(deadline)
		if _, err := c.conn.Write(req); err != nil {
			return nil, err
		}
		buf := make([]byte, 65535)
		for {
			n, err := c.conn.Read(buf)
			if err != nil {
				last = errors.New("no SNMP response (wrong address, community, or the device is down)")
				break
			}
			var vars []snmpVar
			var perr error
			if c.v3 != nil {
				vars, perr = c.v3.response(buf[:n], id)
				if errors.Is(perr, errUSMResync) { // the device's clock moved: ask again with its time
					req, err = c.v3.request(pdu, id, a, b, oids)
					if err != nil {
						return nil, err
					}
					last = perr
					break
				}
			} else {
				vars, perr = parseResponse(buf[:n], id)
			}
			if perr != nil && strings.Contains(perr.Error(), "different request") {
				continue // a late answer to an earlier try
			}
			return vars, perr
		}
	}
	return nil, last
}

func (c *snmpClient) get(ctx context.Context, oids []string) ([]snmpVar, error) {
	return c.exchange(ctx, pduGet, 0, 0, oids)
}

// walk returns every variable under prefix (at most max), using GETBULK.
func (c *snmpClient) walk(ctx context.Context, prefix string, max int) ([]snmpVar, error) {
	var out []snmpVar
	cur := prefix
	for len(out) < max {
		vars, err := c.exchange(ctx, pduGetBulk, 0, 20, []string{cur})
		if err != nil {
			return out, err
		}
		if len(vars) == 0 {
			break
		}
		for _, v := range vars {
			if v.missing() || !strings.HasPrefix(v.OID+".", strings.TrimSuffix(prefix, ".")+".") {
				return out, nil
			}
			out = append(out, v)
			cur = v.OID
			if len(out) >= max {
				break
			}
		}
	}
	return out, nil
}

// ---- the check ----

type oidRule struct {
	OID, Name string
	Min, Max  *float64
	Equals    string
	Rate      bool
}

func parseOIDRules(v any) []oidRule {
	var out []oidRule
	items, _ := v.([]any)
	for _, it := range items {
		switch x := it.(type) {
		case string:
			out = append(out, oidRule{OID: x, Name: x})
		case map[string]any:
			r := oidRule{OID: cfgString(x, "oid", ""), Name: cfgString(x, "name", "")}
			if r.Name == "" {
				r.Name = r.OID
			}
			if n, ok := x["min"].(float64); ok {
				r.Min = &n
			}
			if n, ok := x["max"].(float64); ok {
				r.Max = &n
			}
			r.Equals = cfgString(x, "equals", "")
			r.Rate = cfgBool(x, "rate", false)
			if r.OID != "" {
				out = append(out, r)
			}
		}
	}
	return out
}

const (
	oidSysDescr    = "1.3.6.1.2.1.1.1.0"
	oidSysUpTime   = "1.3.6.1.2.1.1.3.0"
	oidSysName     = "1.3.6.1.2.1.1.5.0"
	oidIfDescr     = "1.3.6.1.2.1.2.2.1.2"
	oidIfSpeed     = "1.3.6.1.2.1.2.2.1.5"
	oidIfOper      = "1.3.6.1.2.1.2.2.1.8"
	oidIfInOct     = "1.3.6.1.2.1.2.2.1.10"
	oidIfInErr     = "1.3.6.1.2.1.2.2.1.14"
	oidIfOutOct    = "1.3.6.1.2.1.2.2.1.16"
	oidIfOutErr    = "1.3.6.1.2.1.2.2.1.20"
	oidIfInDisc    = "1.3.6.1.2.1.2.2.1.13"
	oidIfOutDisc   = "1.3.6.1.2.1.2.2.1.19"
	oidIfName      = "1.3.6.1.2.1.31.1.1.1.1"
	oidIfHCIn      = "1.3.6.1.2.1.31.1.1.1.6"
	oidIfHCOut     = "1.3.6.1.2.1.31.1.1.1.10"
	oidIfHighSpeed = "1.3.6.1.2.1.31.1.1.1.15"
	oidCPULoad     = "1.3.6.1.2.1.25.3.3.1.2"
	oidHrStType    = "1.3.6.1.2.1.25.2.3.1.2"
	oidHrStUnits   = "1.3.6.1.2.1.25.2.3.1.4"
	oidHrStSize    = "1.3.6.1.2.1.25.2.3.1.5"
	oidHrStUsed    = "1.3.6.1.2.1.25.2.3.1.6"
	hrStorageRAM   = "1.3.6.1.2.1.25.2.1.2"
)

func counterDelta(a, b snmpVar) float64 {
	if b.Kind == berCounter32 && b.Uint < a.Uint {
		return float64(uint64(1)<<32-a.Uint) + float64(b.Uint)
	}
	if b.Uint < a.Uint {
		return 0
	}
	return float64(b.Uint - a.Uint)
}

func suffix(oid, prefix string) string { return strings.TrimPrefix(oid, prefix+".") }

type ifRow struct {
	Index   string  `json:"index"`
	Name    string  `json:"name"`
	Up      bool    `json:"up"`
	InBps   float64 `json:"in_bps"`
	OutBps  float64 `json:"out_bps"`
	SpeedBp float64 `json:"speed_bps"`
	UtilPct float64 `json:"util_pct"`
	ErrPS   float64 `json:"errors_per_s"`
	// the same, by direction, and the packets the device dropped on purpose (a full queue or a policy): input discards point at a device short
	// of resources, output discards at a saturated link
	InErrPS   float64 `json:"in_errors_per_s"`
	OutErrPS  float64 `json:"out_errors_per_s"`
	DiscardPS float64 `json:"discards_per_s"`
	InDiscPS  float64 `json:"in_discards_per_s"`
	OutDiscPS float64 `json:"out_discards_per_s"`
}

func walkMap(ctx context.Context, c *snmpClient, prefix string) (map[string]snmpVar, error) {
	vars, err := c.walk(ctx, prefix, 2000)
	m := map[string]snmpVar{}
	for _, v := range vars {
		m[suffix(v.OID, prefix)] = v
	}
	return m, err
}

func interfaceTable(ctx context.Context, c *snmpClient, filter map[string]bool, sample time.Duration) ([]ifRow, error) {
	names, err := walkMap(ctx, c, oidIfName)
	if err != nil || len(names) == 0 {
		if names, err = walkMap(ctx, c, oidIfDescr); err != nil {
			return nil, err
		}
	}
	oper, err := walkMap(ctx, c, oidIfOper)
	if err != nil {
		return nil, err
	}
	hc := true
	in1, _ := walkMap(ctx, c, oidIfHCIn)
	out1, _ := walkMap(ctx, c, oidIfHCOut)
	if len(in1) == 0 { // 32-bit counters only: wraps in under a minute on a gigabit link, so keep the sample short
		hc = false
		in1, _ = walkMap(ctx, c, oidIfInOct)
		out1, _ = walkMap(ctx, c, oidIfOutOct)
	}
	err1, _ := walkMap(ctx, c, oidIfInErr)
	err2, _ := walkMap(ctx, c, oidIfOutErr)
	dsc1, _ := walkMap(ctx, c, oidIfInDisc)
	dsc2, _ := walkMap(ctx, c, oidIfOutDisc)
	speeds, _ := walkMap(ctx, c, oidIfHighSpeed)
	slow, _ := walkMap(ctx, c, oidIfSpeed)
	t0 := time.Now()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(sample):
	}
	var in2, out2 map[string]snmpVar
	if hc {
		in2, _ = walkMap(ctx, c, oidIfHCIn)
		out2, _ = walkMap(ctx, c, oidIfHCOut)
	} else {
		in2, _ = walkMap(ctx, c, oidIfInOct)
		out2, _ = walkMap(ctx, c, oidIfOutOct)
	}
	e1, _ := walkMap(ctx, c, oidIfInErr)
	e2, _ := walkMap(ctx, c, oidIfOutErr)
	d1, _ := walkMap(ctx, c, oidIfInDisc)
	d2, _ := walkMap(ctx, c, oidIfOutDisc)
	secs := time.Since(t0).Seconds()
	var rows []ifRow
	for idx, nv := range names {
		name := nv.text()
		if len(filter) > 0 && !filter[name] && !filter[idx] {
			continue
		}
		r := ifRow{Index: idx, Name: name, Up: oper[idx].Int == 1}
		if a, ok := in1[idx]; ok {
			r.InBps = counterDelta(a, in2[idx]) * 8 / secs
		}
		if a, ok := out1[idx]; ok {
			r.OutBps = counterDelta(a, out2[idx]) * 8 / secs
		}
		if s, ok := speeds[idx]; ok && s.Uint > 0 {
			r.SpeedBp = float64(s.Uint) * 1e6
		} else if s, ok := slow[idx]; ok {
			r.SpeedBp = s.num()
		}
		if r.SpeedBp > 0 {
			r.UtilPct = math.Max(r.InBps, r.OutBps) / r.SpeedBp * 100
		}
		rate := func(a, b snmpVar) float64 {
			if a.Kind == 0 {
				return 0
			}
			return counterDelta(a, b) / secs
		}
		r.InErrPS, r.OutErrPS = rate(err1[idx], e1[idx]), rate(err2[idx], e2[idx])
		r.ErrPS = r.InErrPS + r.OutErrPS
		r.InDiscPS, r.OutDiscPS = rate(dsc1[idx], d1[idx]), rate(dsc2[idx], d2[idx])
		r.DiscardPS = r.InDiscPS + r.OutDiscPS
		rows = append(rows, r)
	}
	sort.Slice(rows, func(i, j int) bool {
		a, _ := strconv.Atoi(rows[i].Index)
		b, _ := strconv.Atoi(rows[j].Index)
		return a < b
	})
	return rows, nil
}

// memoryUsedPct is the share of the device's RAM in use, from the standard host-resources storage table (the row whose type is RAM).
func memoryUsedPct(ctx context.Context, c *snmpClient) (float64, bool) {
	types, err := walkMap(ctx, c, oidHrStType)
	if err != nil || len(types) == 0 {
		return 0, false
	}
	size, _ := walkMap(ctx, c, oidHrStSize)
	used, _ := walkMap(ctx, c, oidHrStUsed)
	for idx, t := range types {
		if t.text() != hrStorageRAM {
			continue
		}
		if sz := size[idx].num(); sz > 0 {
			return used[idx].num() / sz * 100, true
		}
	}
	return 0, false
}

func runSNMP(ctx context.Context, c Check) runOutput {
	v := cfgString(c.Config, "version", "2c")
	if v != "2c" && v != "2" && v != "3" {
		return failed(fmt.Errorf("SNMP version %s is not supported: use 2c or 3", v))
	}
	cl, err := newSNMP(ctx, c.Target, cfgString(c.Config, "community", "public"))
	if err != nil {
		return failed(err)
	}
	defer cl.conn.Close()
	if v == "3" {
		if cl.v3, err = newUSM(c.Config); err != nil {
			return failed(err)
		}
	}
	start := time.Now()
	data := map[string]any{}
	var problems []string
	rules := parseOIDRules(c.Config["oids"])
	preset := cfgString(c.Config, "preset", "")
	if preset != "" {
		rules = append([]oidRule{{OID: oidSysName, Name: "sysName"}, {OID: oidSysDescr, Name: "sysDescr"}, {OID: oidSysUpTime, Name: "sysUpTime"}}, rules...)
	}
	if len(rules) == 0 && preset == "" {
		return failed(errors.New("SNMP check needs OIDs or a preset"))
	}
	sample := time.Duration(clampInt(cfgInt(c.Config, "rate_seconds", 2), 1, 30)) * time.Second
	var first []snmpVar
	if len(rules) > 0 {
		oids := make([]string, len(rules))
		for i, r := range rules {
			oids[i] = r.OID
		}
		if first, err = cl.get(ctx, oids); err != nil {
			return failed(err)
		}
		if len(first) != len(rules) {
			return failed(errors.New("device answered with a different number of values"))
		}
	}
	var second []snmpVar
	for _, r := range rules {
		if r.Rate {
			select {
			case <-ctx.Done():
				return failed(ctx.Err())
			case <-time.After(sample):
			}
			oids := make([]string, len(rules))
			for i, r := range rules {
				oids[i] = r.OID
			}
			if second, err = cl.get(ctx, oids); err != nil {
				return failed(err)
			}
			break
		}
	}
	values := []map[string]any{}
	for i, r := range rules {
		v := first[i]
		row := map[string]any{"name": r.Name, "oid": r.OID, "value": v.text()}
		ok := true
		switch {
		case v.missing():
			ok = false
			problems = append(problems, fmt.Sprintf("%s: the device has no %s", r.Name, r.OID))
		default:
			num, isNum := v.num(), v.isNumber()
			if r.Rate && second != nil && isNum {
				num = counterDelta(v, second[i]) / sample.Seconds()
				row["value"], row["rate_per_s"] = strconv.FormatFloat(num, 'f', 2, 64)+"/s", num
			}
			if r.Min != nil && (!isNum || num < *r.Min) {
				ok = false
				problems = append(problems, fmt.Sprintf("%s is %s, below the minimum %g", r.Name, row["value"], *r.Min))
			}
			if r.Max != nil && (!isNum || num > *r.Max) {
				ok = false
				problems = append(problems, fmt.Sprintf("%s is %s, above the maximum %g", r.Name, row["value"], *r.Max))
			}
			if r.Equals != "" && v.text() != r.Equals {
				ok = false
				problems = append(problems, fmt.Sprintf("%s is %s, expected %s", r.Name, v.text(), r.Equals))
			}
		}
		row["ok"] = ok
		values = append(values, row)
	}
	data["values"] = values
	steps := map[string]int64{"query": ms(time.Since(start))}
	if preset == "interfaces" {
		filter := map[string]bool{}
		for _, n := range strings.FieldsFunc(cfgString(c.Config, "interfaces", ""), func(r rune) bool { return r == ',' || r == ';' }) {
			filter[strings.TrimSpace(n)] = true
		}
		t0 := time.Now()
		rows, err := interfaceTable(ctx, cl, filter, sample)
		if err != nil {
			return failed(err)
		}
		steps["interfaces"] = ms(time.Since(t0))
		data["interfaces"] = rows
		expectUp := map[string]bool{}
		for _, n := range strings.FieldsFunc(cfgString(c.Config, "expect_up", ""), func(r rune) bool { return r == ',' || r == ';' }) {
			expectUp[strings.TrimSpace(n)] = true
		}
		maxUtil := float64(cfgInt(c.Config, "max_util_pct", 0))
		maxErr := float64(cfgInt(c.Config, "max_errors_per_s", 0))
		maxDisc := float64(cfgInt(c.Config, "max_discards_per_s", 0))
		seen := map[string]bool{}
		for _, r := range rows {
			seen[r.Name] = true
			if expectUp[r.Name] && !r.Up {
				problems = append(problems, fmt.Sprintf("interface %s is down", r.Name))
			}
			if maxUtil > 0 && r.UtilPct > maxUtil {
				problems = append(problems, fmt.Sprintf("interface %s is %.0f%% utilised (limit %.0f%%)", r.Name, r.UtilPct, maxUtil))
			}
			if maxErr > 0 && r.ErrPS > maxErr {
				problems = append(problems, fmt.Sprintf("interface %s has %.1f errors/s (limit %.0f)", r.Name, r.ErrPS, maxErr))
			}
			if maxDisc > 0 && r.DiscardPS > maxDisc {
				problems = append(problems, fmt.Sprintf("interface %s drops %.1f packets/s (limit %.0f)", r.Name, r.DiscardPS, maxDisc))
			}
		}
		for n := range expectUp {
			if !seen[n] {
				problems = append(problems, fmt.Sprintf("interface %s was not found on the device", n))
			}
		}
	}
	if preset == "neighbors" {
		t0 := time.Now()
		rows, err := neighborTable(ctx, cl)
		if err != nil {
			return failed(err)
		}
		steps["neighbors"] = ms(time.Since(t0))
		data["neighbors"] = rows
		var expect []string
		for _, n := range strings.FieldsFunc(cfgString(c.Config, "expect_neighbors", ""), func(r rune) bool { return r == ',' || r == ';' || r == '\n' }) {
			if n = strings.TrimSpace(n); n != "" {
				expect = append(expect, n)
			}
		}
		problems = append(problems, checkNeighbors(rows, expect, cfgInt(c.Config, "min_neighbors", 0))...)
	}
	if preset != "" {
		if rows, err := cl.walk(ctx, oidCPULoad, 64); err == nil && len(rows) > 0 {
			var sum float64
			for _, r := range rows {
				sum += r.num()
			}
			avg := sum / float64(len(rows))
			data["cpu_load_pct"] = math.Round(avg*10) / 10
			if max := cfgInt(c.Config, "max_cpu_pct", 0); max > 0 && avg > float64(max) {
				problems = append(problems, fmt.Sprintf("CPU load is %.0f%% (limit %d%%)", avg, max))
			}
		}
		if pct, ok := memoryUsedPct(ctx, cl); ok {
			data["memory_used_pct"] = math.Round(pct*10) / 10
			if max := cfgInt(c.Config, "max_memory_pct", 0); max > 0 && pct > float64(max) {
				problems = append(problems, fmt.Sprintf("memory is %.0f%% used (limit %d%%)", pct, max))
			}
		}
	}
	out := runOutput{Result: Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: steps, Data: mustJSON(data)}}
	if len(problems) > 0 {
		out.Result.Status = "failed"
		out.Result.Error = strings.Join(problems, "; ")
		if len(out.Result.Error) > 400 {
			out.Result.Error = out.Result.Error[:400] + "…"
		}
	}
	return out
}
