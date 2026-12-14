package main

import (
	"context"
	"net"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A small SNMP agent: serves a table of OIDs for GET, GETNEXT and GETBULK. Counters can advance on
// every read.
type fakeAgent struct {
	community string
	mu        sync.Mutex // guards vars: a test may advance counters while the server goroutine reads
	vars      map[string]snmpVar
	reads     atomic.Int64
}

func oidLess(a, b string) bool {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(pa) && i < len(pb); i++ {
		x, y := mustAtoi(pa[i]), mustAtoi(pb[i])
		if x != y {
			return x < y
		}
	}
	return len(pa) < len(pb)
}
func mustAtoi(s string) int {
	n := 0
	for _, c := range s {
		n = n*10 + int(c-'0')
	}
	return n
}

func (f *fakeAgent) next(oid string) (snmpVar, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	keys := make([]string, 0, len(f.vars))
	for k := range f.vars {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return oidLess(keys[i], keys[j]) })
	for _, k := range keys {
		if oidLess(oid, k) {
			return f.vars[k], true
		}
	}
	return snmpVar{}, false
}

func encodeVar(v snmpVar) []byte {
	eo, _ := encodeOID(v.OID)
	var val []byte
	switch v.Kind {
	case berInt:
		val = berInteger(v.Int)
	case berCounter32, berGauge32, berTimeTicks, berCounter64:
		var b []byte
		for x := v.Uint; x > 0; x >>= 8 {
			b = append([]byte{byte(x)}, b...)
		}
		if len(b) == 0 || b[0]&0x80 != 0 {
			b = append([]byte{0}, b...)
		}
		val = tlv(v.Kind, b)
	case berOctets:
		val = tlv(berOctets, v.Raw)
	case berOID:
		o, _ := encodeOID(string(v.Raw))
		val = tlv(berOID, o)
	case berNoSuchObj, berEndOfMib:
		val = tlv(v.Kind, nil)
	}
	return tlv(berSeq, append(tlv(berOID, eo), val...))
}

func (f *fakeAgent) serve(t *testing.T) string {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 65535)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			r := &berReader{buf[:n]}
			_, msg, _ := r.next()
			m := &berReader{msg}
			m.next()
			_, comm, _ := m.next()
			pt, pdu, _ := m.next()
			if string(comm) != f.community {
				continue // wrong community: silence, like a real agent
			}
			p := &berReader{pdu}
			_, idb, _ := p.next()
			_, a, _ := p.next()
			_, b, _ := p.next()
			_, list, _ := p.next()
			var oids []string
			l := &berReader{list}
			for len(l.b) > 0 {
				_, vb, _ := l.next()
				v, _ := parseVar(vb)
				oids = append(oids, v.OID)
			}
			var out []byte
			f.reads.Add(1)
			switch pt {
			case pduGet:
				for _, o := range oids {
					f.mu.Lock()
					v, ok := f.vars[o]
					f.mu.Unlock()
					if !ok {
						v = snmpVar{OID: o, Kind: berNoSuchObj}
					}
					out = append(out, encodeVar(v)...)
				}
			case pduGetBulk:
				cur, reps := oids[0], int(decodeInt(b))
				_ = a
				for i := 0; i < reps; i++ {
					v, ok := f.next(cur)
					if !ok {
						out = append(out, encodeVar(snmpVar{OID: cur, Kind: berEndOfMib})...)
						break
					}
					out = append(out, encodeVar(v)...)
					cur = v.OID
				}
			}
			body := append(append(append(tlv(berInt, idb), berInteger(0)...), berInteger(0)...), tlv(berSeq, out)...)
			resp := tlv(berSeq, append(append(berInteger(1), tlv(berOctets, comm)...), tlv(pduResponse, body)...))
			pc.WriteTo(resp, from)
		}
	}()
	return pc.LocalAddr().String()
}

func str(oid, s string) snmpVar          { return snmpVar{OID: oid, Kind: berOctets, Raw: []byte(s)} }
func num(oid string, n int64) snmpVar    { return snmpVar{OID: oid, Kind: berInt, Int: n} }
func ctr(oid string, n uint64) snmpVar   { return snmpVar{OID: oid, Kind: berCounter32, Uint: n} }
func gauge(oid string, n uint64) snmpVar { return snmpVar{OID: oid, Kind: berGauge32, Uint: n} }

func TestBERRoundTrip(t *testing.T) {
	for _, n := range []int64{0, 1, 127, 128, 255, 256, -1, -128, -129, 65535, 1 << 40, -(1 << 40)} {
		_, c, err := (&berReader{berInteger(n)}).next()
		if err != nil || decodeInt(c) != n {
			t.Fatalf("%d -> %v %v", n, c, err)
		}
	}
	for _, oid := range []string{"1.3.6.1.2.1.1.1.0", "1.3.6.1.4.1.2021.10.1.3.1", "1.3.6.1.2.1.31.1.1.1.6.128", "2.100.3"} {
		b, err := encodeOID(oid)
		if err != nil || oidString(b) != oid {
			t.Fatalf("%s -> %s %v", oid, oidString(b), err)
		}
	}
	if len(berLen(300)) != 3 || len(berLen(100)) != 1 {
		t.Fatal("length encoding")
	}
	if _, err := encodeOID("nope"); err == nil {
		t.Fatal("bad OID accepted")
	}
}

func baseAgent() *fakeAgent {
	return &fakeAgent{community: "secret", vars: map[string]snmpVar{
		oidSysDescr: str(oidSysDescr, "Fake router 1.0"), oidSysUpTime: {OID: oidSysUpTime, Kind: berTimeTicks, Uint: 8640000}, oidSysName: str(oidSysName, "edge-1"),
		"1.3.6.1.4.1.9.9.109.1.1.1.1.7.1": gauge("1.3.6.1.4.1.9.9.109.1.1.1.1.7.1", 91),
	}}
}

func TestSNMPGetThresholds(t *testing.T) {
	a := baseAgent()
	addr := a.serve(t)
	ctx := ctx5(t)
	rules := []any{
		map[string]any{"oid": oidSysName, "name": "name", "equals": "edge-1"},
		map[string]any{"oid": "1.3.6.1.4.1.9.9.109.1.1.1.1.7.1", "name": "cpu", "max": float64(80)},
		map[string]any{"oid": "1.3.6.1.2.1.99.9.9", "name": "missing"},
	}
	o := runSNMP(ctx, Check{Target: addr, Config: map[string]any{"community": "secret", "oids": rules}})
	if o.Result.Status != "failed" || !strings.Contains(o.Result.Error, "cpu is 91, above the maximum 80") || !strings.Contains(o.Result.Error, "missing: the device has no") {
		t.Fatalf("%+v", o.Result)
	}
	if strings.Contains(o.Result.Error, "name") {
		t.Fatalf("a passing rule must not appear: %s", o.Result.Error)
	}
	rules[1].(map[string]any)["max"], rules[2] = float64(95), map[string]any{"oid": oidSysName, "name": "name2", "equals": "other"}
	if o = runSNMP(ctx, Check{Target: addr, Config: map[string]any{"community": "secret", "oids": rules}}); !strings.Contains(o.Result.Error, "name2 is edge-1, expected other") {
		t.Fatalf("%+v", o.Result)
	}
	rules[2] = oidSysDescr
	if o = runSNMP(ctx, Check{Target: addr, Config: map[string]any{"community": "secret", "oids": rules}}); o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	if o = runSNMP(ctx, Check{Target: addr, Config: map[string]any{"community": "wrong", "oids": rules}}); !strings.Contains(o.Result.Error, "no SNMP response") {
		t.Fatalf("a wrong community should say so: %+v", o.Result)
	}
	if o = runSNMP(ctx, Check{Target: addr, Config: map[string]any{"version": "3", "oids": rules}}); !strings.Contains(o.Result.Error, "needs a user name") {
		t.Fatalf("%+v", o.Result)
	}
}

func TestSNMPInterfacePreset(t *testing.T) {
	a := baseAgent()
	add := func(v snmpVar) { a.vars[v.OID] = v }
	for i, n := range []string{"eth0", "eth1", "eth10"} {
		idx := map[int]string{0: "1", 1: "2", 2: "10"}[i]
		add(str(oidIfName+"."+idx, n))
		add(num(oidIfOper+"."+idx, map[string]int64{"eth0": 1, "eth1": 2, "eth10": 1}[n]))
		add(ctr(oidIfInOct+"."+idx, 1000))
		add(ctr(oidIfOutOct+"."+idx, 2000))
		add(ctr(oidIfInErr+"."+idx, 0))
		add(ctr(oidIfOutErr+"."+idx, 0))
		add(num(oidIfSpeed+"."+idx, 8_000_000)) // 8 Mbit/s so 1 MB/s is a full link
	}
	addr := a.serve(t)
	// advance eth0's input counter between the two samples: the first walk sees 1000, later ones
	// more
	go func() {
		for i := 0; i < 400; i++ {
			time.Sleep(10 * time.Millisecond)
			a.mu.Lock()
			v := a.vars[oidIfInOct+".1"]
			v.Uint += 1000000
			a.vars[oidIfInOct+".1"] = v
			a.mu.Unlock()
		}
	}()
	o := runSNMP(ctx5(t), Check{Target: addr, Config: map[string]any{"community": "secret", "preset": "interfaces", "rate_seconds": float64(1), "expect_up": "eth0,eth1,eth9", "max_util_pct": float64(50)}})
	for _, want := range []string{"interface eth1 is down", "interface eth9 was not found", "interface eth0 is"} {
		if !strings.Contains(o.Result.Error, want) {
			t.Fatalf("missing %q in %q", want, o.Result.Error)
		}
	}
	d := decode(t, o)
	rows := d["interfaces"].([]any)
	if len(rows) != 3 || rows[0].(map[string]any)["name"] != "eth0" || rows[2].(map[string]any)["name"] != "eth10" {
		t.Fatalf("rows should be in index order: %v", rows)
	}
	if rows[0].(map[string]any)["in_bps"].(float64) <= 0 || rows[1].(map[string]any)["up"] != false || d["values"] == nil {
		t.Fatalf("%v", rows)
	}
	o = runSNMP(ctx5t(t), Check{Target: addr, Config: map[string]any{"community": "secret", "preset": "interfaces", "rate_seconds": float64(1), "interfaces": "eth1", "expect_up": ""}})
	if o.Result.Status != "passed" || len(decode(t, o)["interfaces"].([]any)) != 1 {
		t.Fatalf("a filtered, unconstrained run should pass: %+v", o.Result)
	}
}

func ctx5t(t *testing.T) context.Context { return ctx5(t) }

func TestCounterWrap(t *testing.T) {
	if d := counterDelta(snmpVar{Kind: berCounter32, Uint: 4294967290}, snmpVar{Kind: berCounter32, Uint: 10}); d != 16 {
		t.Fatalf("32-bit wrap: %v", d)
	}
	if d := counterDelta(snmpVar{Kind: berCounter64, Uint: 50}, snmpVar{Kind: berCounter64, Uint: 40}); d != 0 {
		t.Fatalf("64-bit reset: %v", d)
	}
}

// Against a real net-snmp agent when one is available: SNMPD_TEST_ADDR=127.0.0.1:16161
// SNMPD_TEST_COMMUNITY=public
func TestSNMPAgainstRealSnmpd(t *testing.T) {
	addr := os.Getenv("SNMPD_TEST_ADDR")
	if addr == "" {
		t.Skip("set SNMPD_TEST_ADDR to test against a real net-snmp agent")
	}
	comm := os.Getenv("SNMPD_TEST_COMMUNITY")
	o := runSNMP(ctx5(t), Check{Target: addr, Config: map[string]any{"community": comm, "preset": "interfaces", "rate_seconds": float64(1),
		"oids": []any{map[string]any{"oid": "1.3.6.1.2.1.1.5.0", "name": "sysName"}, map[string]any{"oid": "1.3.6.1.2.1.1.3.0", "name": "uptime", "min": float64(1)}}}})
	t.Logf("%s %s", o.Result.Status, o.Result.Data)
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	d := decode(t, o)
	if rows, _ := d["interfaces"].([]any); len(rows) == 0 {
		t.Fatalf("no interfaces from a real agent: %v", d)
	}
	cl, err := newSNMP(ctx5(t), addr, comm)
	if err != nil {
		t.Fatal(err)
	}
	vars, err := cl.walk(ctx5(t), "1.3.6.1.2.1.1", 100) // the whole system group, several GETBULK pages
	if err != nil || len(vars) < 5 {
		t.Fatalf("walk: %d vars, %v", len(vars), err)
	}
	if _, err := cl.get(ctx5(t), []string{"1.3.6.1.2.1.1.1.0", "1.3.6.1.2.1.1.5.0", "1.3.6.1.99.1.0"}); err != nil {
		t.Fatal(err)
	}
}

func TestSNMPDiscardsAndMemory(t *testing.T) {
	a := baseAgent()
	add := func(v snmpVar) { a.vars[v.OID] = v }
	add(str(oidIfName+".1", "eth0"))
	add(num(oidIfOper+".1", 1))
	for _, o := range []string{oidIfInOct, oidIfOutOct, oidIfInErr, oidIfOutErr, oidIfInDisc, oidIfOutDisc} {
		add(ctr(o+".1", 0))
	}
	add(num(oidIfSpeed+".1", 8_000_000))
	// two storage rows: a disk and the RAM, 3 of 4 units used
	add(snmpVar{OID: oidHrStType + ".1", Kind: berOID, Raw: []byte("1.3.6.1.2.1.25.2.1.4")})
	add(snmpVar{OID: oidHrStType + ".2", Kind: berOID, Raw: []byte(hrStorageRAM)})
	add(num(oidHrStSize+".1", 1000))
	add(num(oidHrStUsed+".1", 10))
	add(num(oidHrStSize+".2", 4))
	add(num(oidHrStUsed+".2", 3))
	addr := a.serve(t)
	go func() {
		for i := 0; i < 400; i++ {
			time.Sleep(10 * time.Millisecond)
			a.mu.Lock()
			v := a.vars[oidIfOutDisc+".1"]
			v.Uint += 50
			a.vars[oidIfOutDisc+".1"] = v
			a.mu.Unlock()
		}
	}()
	o := runSNMP(ctx5(t), Check{Target: addr, Config: map[string]any{"community": "secret", "preset": "interfaces", "rate_seconds": float64(1), "max_discards_per_s": float64(10), "max_memory_pct": float64(70)}})
	for _, want := range []string{"interface eth0 drops", "memory is 75% used (limit 70%)"} {
		if !strings.Contains(o.Result.Error, want) {
			t.Fatalf("missing %q in %q", want, o.Result.Error)
		}
	}
	d := decode(t, o)
	row := d["interfaces"].([]any)[0].(map[string]any)
	if row["out_discards_per_s"].(float64) <= 0 || row["in_discards_per_s"].(float64) != 0 || d["memory_used_pct"].(float64) != 75 {
		t.Fatalf("%v %v", row, d["memory_used_pct"])
	}
}

func TestSNMPNeighbors(t *testing.T) {
	a := baseAgent()
	add := func(v snmpVar) { a.vars[v.OID] = v }
	add(str(oidIfName+".3", "Gi0/3"))
	add(str(oidIfName+".7", "Gi0/7"))
	// LLDP: a switch on local port 3, identified by a MAC chassis and a port name
	row := ".0.3.1" // timeMark.localPort.remoteIndex
	add(num(oidLLDPRem+".4"+row, 4))
	add(snmpVar{OID: oidLLDPRem + ".5" + row, Kind: berOctets, Raw: []byte{0xaa, 0xbb, 0xcc, 0x00, 0x11, 0x22}})
	add(num(oidLLDPRem+".6"+row, 5))
	add(str(oidLLDPRem+".7"+row, "Ethernet1/9"))
	add(str(oidLLDPRem+".9"+row, "core-sw-2"))
	add(str(oidLLDPRem+".10"+row, "Switch OS 9.3\nbuild 7"))
	// CDP: a router on interface 7
	add(snmpVar{OID: oidCDPCache + ".4.7.1", Kind: berOctets, Raw: []byte{10, 1, 2, 3}})
	add(str(oidCDPCache+".6.7.1", "edge-9"))
	add(str(oidCDPCache+".7.7.1", "GigabitEthernet0/1"))
	add(str(oidCDPCache+".8.7.1", "ISR4331"))
	addr := a.serve(t)
	cfg := func(extra map[string]any) Check {
		m := map[string]any{"community": "secret", "preset": "neighbors"}
		for k, v := range extra {
			m[k] = v
		}
		return Check{Target: addr, Config: m}
	}
	o := runSNMP(ctx5t(t), cfg(map[string]any{"expect_neighbors": "core-sw-2, Gi0/7=edge-9", "min_neighbors": float64(2)}))
	if o.Result.Status != "passed" {
		t.Fatalf("%+v", o.Result)
	}
	rows := decode(t, o)["neighbors"].([]any)
	if len(rows) != 2 {
		t.Fatalf("neighbours: %v", rows)
	}
	l := rows[0].(map[string]any)
	if l["protocol"] != "lldp" || l["local_port"] != "Gi0/3" || l["name"] != "core-sw-2" || l["port"] != "Ethernet1/9" || l["chassis"] != "aa:bb:cc:00:11:22" || l["description"] != "Switch OS 9.3 build 7" {
		t.Fatalf("lldp neighbour: %v", l)
	}
	c := rows[1].(map[string]any)
	if c["protocol"] != "cdp" || c["local_port"] != "Gi0/7" || c["address"] != "10.1.2.3" || c["description"] != "ISR4331" {
		t.Fatalf("cdp neighbour: %v", c)
	}
	o = runSNMP(ctx5t(t), cfg(map[string]any{"expect_neighbors": "core-sw-2, Gi0/3=edge-9, other", "min_neighbors": float64(5)}))
	for _, want := range []string{"2 neighbour(s) seen, expected at least 5", "edge-9 was not seen on Gi0/3", "neighbour other was not seen"} {
		if !strings.Contains(o.Result.Error, want) {
			t.Fatalf("missing %q in %q", want, o.Result.Error)
		}
	}
}
