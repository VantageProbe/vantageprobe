package main

import (
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"sort"
	"strings"
	"unicode/utf8"
)

// Who the device is connected to, from what it learned of its neighbours: LLDP (IEEE 802.1AB, the
// LLDP-MIB) and CDP (the Cisco discovery protocol MIB, which many other makers also answer). This
// is the discovery of what sits at the other end of each port; it reads the device's own tables and
// sends nothing to the neighbours.

const (
	oidLLDPRem     = "1.0.8802.1.1.2.1.4.1.1"   // lldpRemEntry; the columns follow
	oidLLDPLocPort = "1.0.8802.1.1.2.1.3.7.1.4" // lldpLocPortDesc
	oidCDPCache    = "1.3.6.1.4.1.9.9.23.1.2.1.1"
)

type neighbor struct {
	Protocol    string `json:"protocol"` // lldp or cdp
	LocalPort   string `json:"local_port"`
	Name        string `json:"name,omitempty"`
	Port        string `json:"port,omitempty"`
	Chassis     string `json:"chassis,omitempty"`
	Address     string `json:"address,omitempty"`
	Description string `json:"description,omitempty"`
}

// lldpID renders a chassis or port identifier by its subtype (RFC 2922 / IEEE 802.1AB tables).
func lldpID(subtype int64, raw []byte) string {
	switch subtype {
	case 4, 3: // a MAC address, for the chassis (4) and for the port (3)
		if len(raw) == 6 {
			parts := make([]string, 6)
			for i, b := range raw {
				parts[i] = fmt.Sprintf("%02x", b)
			}
			return strings.Join(parts, ":")
		}
	case 5: // a network address: a family byte, then the address
		if len(raw) == 5 && raw[0] == 1 {
			return net.IP(raw[1:]).String()
		}
		if len(raw) == 17 && raw[0] == 2 {
			return net.IP(raw[1:]).String()
		}
	}
	if utf8.Valid(raw) && !strings.ContainsFunc(string(raw), func(r rune) bool { return r < 32 }) {
		return string(raw)
	}
	return hex.EncodeToString(raw)
}

func cleanText(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		if r < 32 {
			return ' '
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if len(s) > max {
		s = strings.ToValidUTF8(s[:max], "") + "…"
	}
	return s
}

func neighborTable(ctx context.Context, c *snmpClient) ([]neighbor, error) {
	ifNames, _ := walkMap(ctx, c, oidIfName)
	if len(ifNames) == 0 {
		ifNames, _ = walkMap(ctx, c, oidIfDescr)
	}
	locPorts, _ := walkMap(ctx, c, oidLLDPLocPort)
	local := func(idx string) string {
		if v, ok := locPorts[idx]; ok && v.text() != "" {
			return cleanText(v.text(), 80)
		}
		if v, ok := ifNames[idx]; ok {
			return cleanText(v.text(), 80)
		}
		return idx
	}
	var out []neighbor
	// LLDP: the row index is timeMark.localPortNum.remoteIndex
	col := func(n int) map[string]snmpVar {
		m, _ := walkMap(ctx, c, fmt.Sprintf("%s.%d", oidLLDPRem, n))
		return m
	}
	chassisType, chassis, portType, port, portDesc, sysName, sysDesc := col(4), col(5), col(6), col(7), col(8), col(9), col(10)
	for idx, ch := range chassis {
		parts := strings.Split(idx, ".")
		if len(parts) < 3 {
			continue
		}
		n := neighbor{Protocol: "lldp", LocalPort: local(parts[1])}
		n.Chassis = lldpID(chassisType[idx].Int, ch.Raw)
		if pv, ok := port[idx]; ok {
			n.Port = lldpID(portType[idx].Int, pv.Raw)
		}
		if d, ok := portDesc[idx]; ok && d.text() != "" && n.Port == "" {
			n.Port = cleanText(d.text(), 80)
		}
		n.Name = cleanText(sysName[idx].text(), 120)
		n.Description = cleanText(sysDesc[idx].text(), 160)
		if n.Name == "" {
			n.Name = n.Chassis
		}
		out = append(out, n)
	}
	// CDP: the row index is ifIndex.cacheIndex
	cdpCol := func(n int) map[string]snmpVar {
		m, _ := walkMap(ctx, c, fmt.Sprintf("%s.%d", oidCDPCache, n))
		return m
	}
	addr, dev, devPort, platform := cdpCol(4), cdpCol(6), cdpCol(7), cdpCol(8)
	for idx, d := range dev {
		parts := strings.Split(idx, ".")
		if len(parts) < 2 {
			continue
		}
		n := neighbor{Protocol: "cdp", LocalPort: local(parts[0]), Name: cleanText(d.text(), 120), Port: cleanText(devPort[idx].text(), 80), Description: cleanText(platform[idx].text(), 160)}
		if a, ok := addr[idx]; ok && len(a.Raw) == 4 {
			n.Address = net.IP(a.Raw).String()
		}
		out = append(out, n)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LocalPort != out[j].LocalPort {
			return out[i].LocalPort < out[j].LocalPort
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// checkNeighbors compares what the device sees with what the check expects: names (or "port=name")
// that must be present, and a minimum count.
func checkNeighbors(rows []neighbor, expect []string, min int) []string {
	var problems []string
	if min > 0 && len(rows) < min {
		problems = append(problems, fmt.Sprintf("%d neighbour(s) seen, expected at least %d", len(rows), min))
	}
	for _, e := range expect {
		port, name := "", e
		if i := strings.Index(e, "="); i > 0 {
			port, name = strings.TrimSpace(e[:i]), strings.TrimSpace(e[i+1:])
		}
		found := false
		for _, r := range rows {
			if strings.EqualFold(r.Name, name) && (port == "" || r.LocalPort == port) {
				found = true
				break
			}
		}
		if !found {
			where := ""
			if port != "" {
				where = " on " + port
			}
			problems = append(problems, fmt.Sprintf("neighbour %s was not seen%s", name, where))
		}
	}
	return problems
}
