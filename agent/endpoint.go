package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Endpoint mode (AGENT_MODE=endpoint): the agent runs on a laptop or desktop and reports what the
// person using it experiences:
// the Wi-Fi link, the gateway, DNS, VPN, load on the machine, and the response of the apps and
// sites the team cares about.
// Like every agent it only calls out: it enrolls once with a team token, then checks in over HTTPS
// and is told what to test.

type wifiInfo struct {
	SSID    string  `json:"ssid,omitempty"`
	RSSI    *int    `json:"rssi_dbm,omitempty"`
	Signal  *int    `json:"signal_pct,omitempty"`
	LinkMbp float64 `json:"link_mbps,omitempty"`
	Channel int     `json:"channel,omitempty"`
	FreqMHz int     `json:"freq_mhz,omitempty"`
	Band    string  `json:"band,omitempty"`
	BSSID   string  `json:"bssid,omitempty"` // the access point this machine is attached to, lower case; a change with the same SSID is a roam
}

type gwInfo struct {
	IP      string   `json:"ip"`
	Probe   string   `json:"probe,omitempty"` // icmp, or tcp when the machine does not let the agent send pings
	Iface   string   `json:"iface,omitempty"`
	RTTMs   *float64 `json:"rtt_ms,omitempty"`
	LossPct *float64 `json:"loss_pct,omitempty"`
}

type epNet struct {
	Iface string `json:"iface,omitempty"`
	Type  string `json:"type"` // wifi | ethernet | cellular | other | none (no default route: nothing to reach the internet with)
}

// routeInfo is the machine's way out: the default route, and what kind of interface it leaves
// through.
type routeInfo struct{ IP, Iface, Kind string }

// routes separates the physical way out (Ethernet, Wi-Fi, cellular) from a VPN tunnel that sits on
// top of it. With a VPN up the
// default route belongs to the tunnel, so reading only that route would call a Wi-Fi laptop
// "ethernet" and time the VPN's
// gateway instead of the local one.
type routes struct{ Primary, VPN routeInfo }

type routeCand struct {
	routeInfo
	Metric  int
	VPN     bool
	Virtual bool // a virtual adapter that is not a VPN (Hyper-V, VMware, WSL): never the way out while a real one is
}

// chooseRoutes picks, from every default (or split-default) route, the best physical one and the
// best VPN one by metric.
func chooseRoutes(c []routeCand) routes {
	var out routes
	bestP, bestV := 1<<30, 1<<30
	bestVirtual := true
	for _, r := range c {
		if r.VPN {
			if r.Metric < bestV {
				bestV, out.VPN = r.Metric, routeInfo{IP: r.IP, Iface: r.Iface, Kind: "vpn"}
			}
		} else if r.IP != "" && (bestVirtual && !r.Virtual || r.Virtual == bestVirtual && r.Metric < bestP) {
			// a real adapter beats a virtual one whatever the metric; between equals the lower metric wins
			bestP, bestVirtual, out.Primary = r.Metric, r.Virtual, r.routeInfo
		}
	}
	return out
}

var vpnDesc = regexp.MustCompile(`(?i)tap-windows|wintun|wireguard|openvpn|anyconnect|cisco|fortinet|forticlient|globalprotect|palo alto|pangp|juniper|pulse|nordlynx|tailscale|zerotier|sonicwall|check point|softether|\bvpn\b|l2tp|pptp|sstp|ppp`)

func isVPNAdapter(alias, desc string) bool {
	return vpnNames.MatchString(alias) || vpnDesc.MatchString(desc)
}

// Linux /proc/net/route: every default route, including the two halves (0.0.0.0/1 and 128.0.0.0/1)
// most VPN clients install.
func parseProcNetRoutes(s string, isVPN func(iface string) bool) []routeCand {
	var out []routeCand
	for i, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if i == 0 || len(f) < 8 || (f[1] != "00000000" && f[1] != "00000080") || (f[7] != "00000000" && f[7] != "00000080") {
			continue
		}
		flags, _ := strconv.ParseUint(f[3], 16, 32)
		metric, _ := strconv.Atoi(f[6])
		ip := ""
		if n, err := strconv.ParseUint(f[2], 16, 32); err == nil && n != 0 {
			ip = net.IPv4(byte(n), byte(n>>8), byte(n>>16), byte(n>>24)).String()
		}
		vpn := isVPN(f[0])
		if !vpn && (flags&0x2 == 0 || ip == "") { // a physical way out needs a gateway
			continue
		}
		out = append(out, routeCand{routeInfo{IP: ip, Iface: f[0]}, metric, vpn, false})
	}
	return out
}

// macOS netstat -rn -f inet: "default 192.168.1.1 UGScg en0", "default link#15 UCSIg utun3", "0/1
// 10.8.0.1 UGSc utun3".
func parseNetstatRoutes(s string) []routeCand {
	var out []routeCand
	n := 0
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) < 4 || (f[0] != "default" && f[0] != "0/1" && f[0] != "128.0/1") {
			continue
		}
		n++
		ip := ""
		if net.ParseIP(f[1]) != nil {
			ip = f[1]
		}
		iface := f[3]
		vpn := isVPNAdapter(iface, "")
		if !vpn && ip == "" {
			continue
		}
		out = append(out, routeCand{routeInfo{IP: ip, Iface: iface}, n, vpn, false})
	}
	return out
}

// Windows (see winRoutesScript): "R|nexthop|alias|media|description|metric" for each default route
// on an adapter that is up, and
// "A|alias|media|description" for each adapter that is up, so a VPN adapter without a default route
// is still found.
func parseWinRoutes(s string) (cands []routeCand, vpnAdapter string) {
	for _, l := range strings.Split(s, "\n") {
		f := strings.Split(strings.TrimSpace(l), "|")
		switch {
		case len(f) >= 4 && f[0] == "A":
			if vpnAdapter == "" && isVPNAdapter(f[1], f[3]) {
				vpnAdapter = f[1]
			}
		case len(f) >= 6 && f[0] == "R":
			ip := ""
			if net.ParseIP(f[1]) != nil && f[1] != "0.0.0.0" {
				ip = f[1]
			}
			vpn := isVPNAdapter(f[2], f[4])
			if !vpn && ip == "" {
				continue
			}
			metric, _ := strconv.Atoi(strings.TrimSpace(f[5]))
			// optional: whether it is a physical adapter, and the number Windows gives its medium (see mediumKind)
			hardware, ndis := "", ""
			if len(f) >= 7 {
				hardware = strings.TrimSpace(f[6])
			}
			if len(f) >= 8 {
				ndis = strings.TrimSpace(f[7])
			}
			kind := mediumKind(ndis, f[3])
			if kind == "" {
				kind = netTypeFor(f[2], false)
			}
			cands = append(cands, routeCand{routeInfo{IP: ip, Iface: f[2], Kind: kind}, metric, vpn, !vpn && strings.EqualFold(hardware, "false")})
		}
	}
	return cands, vpnAdapter
}

const winRoutesScript = "$ad = @{}; Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { $ad[[int]$_.ifIndex] = $_; \"A|$($_.Name)|$($_.PhysicalMediaType)|$($_.InterfaceDescription)\" }; " +
	"Get-NetRoute -DestinationPrefix '0.0.0.0/0','0.0.0.0/1','128.0.0.0/1' -ErrorAction SilentlyContinue | ForEach-Object { $a = $ad[[int]$_.InterfaceIndex]; if ($a) { $m = (Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).InterfaceMetric; \"R|$($_.NextHop)|$($_.InterfaceAlias)|$($a.PhysicalMediaType)|$($a.InterfaceDescription)|$($_.RouteMetric + $m)|$($a.HardwareInterface)|$($a.NdisPhysicalMedium)\" } }"

type EndpointSample struct {
	TS         time.Time     `json:"ts"`
	Net        epNet         `json:"net"`
	Wifi       *wifiInfo     `json:"wifi,omitempty"`
	Gateway    *gwInfo       `json:"gateway,omitempty"`
	DNSMs      *float64      `json:"dns_ms,omitempty"`
	DNSError   string        `json:"dns_error,omitempty"`
	VPN        bool          `json:"vpn"`
	VPNIface   string        `json:"vpn_iface,omitempty"`
	VPNGateway *gwInfo       `json:"vpn_gateway,omitempty"` // the far end of the tunnel as this device sees it: latency and loss through the VPN
	CPUPct     *float64      `json:"cpu_pct,omitempty"`
	MemPct     *float64      `json:"mem_pct,omitempty"`
	Battery    *int          `json:"battery_pct,omitempty"`
	Charging   *bool         `json:"charging,omitempty"` // plugged in (charging, full, or held below full on mains)
	UptimeS    int64         `json:"uptime_s,omitempty"`
	Adapters   []adapterInfo `json:"adapters,omitempty"` // every network adapter that is up, and which one the traffic uses
}

type EndpointResult struct {
	TestID     string           `json:"test_id"`
	TS         time.Time        `json:"ts"`
	Status     string           `json:"status"`
	DurationMs int64            `json:"duration_ms"`
	Error      string           `json:"error,omitempty"`
	Steps      map[string]int64 `json:"steps,omitempty"`
	Data       json.RawMessage  `json:"data,omitempty"`
	Hops       []Hop            `json:"hops,omitempty"` // the route to the app, traced now and then (endpointpath.go)
}

type endpointTest struct {
	ID       string         `json:"id"`
	Type     string         `json:"type"`
	Target   string         `json:"target"`
	Config   map[string]any `json:"config"`
	Interval int            `json:"interval_seconds"`
	Timeout  int            `json:"timeout_seconds"`
}

type checkinResponse struct {
	Tests    []endpointTest `json:"tests"`
	Interval int            `json:"interval_seconds"`
	DNSProbe string         `json:"dns_probe"`
	Observe  []string       `json:"observe"`
}

// ---- parsers: pure functions over what each operating system prints, so they can be tested
// without the OS ----

func intPtr(n int) *int         { return &n }
func f64Ptr(f float64) *float64 { return &f }
func boolPtr(b bool) *bool      { return &b }
func bandOf(mhz int) string {
	switch {
	case mhz >= 5925:
		return "6 GHz"
	case mhz >= 4900:
		return "5 GHz"
	case mhz >= 2400:
		return "2.4 GHz"
	}
	return ""
}
func channelOf(mhz int) int {
	switch {
	case mhz >= 5955:
		return (mhz - 5950) / 5
	case mhz >= 5000:
		return (mhz - 5000) / 5
	case mhz == 2484:
		return 14
	case mhz >= 2412:
		return (mhz - 2407) / 5
	}
	return 0
}

var iwSignal = regexp.MustCompile(`signal:\s*(-?\d+)`)

// iw dev <iface> link
func parseIwLink(s string) *wifiInfo {
	if !strings.Contains(s, "Connected to") {
		return nil
	}
	w := &wifiInfo{}
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		switch {
		case strings.HasPrefix(l, "Connected to "):
			if f := strings.Fields(strings.TrimPrefix(l, "Connected to ")); len(f) > 0 {
				w.BSSID = normBSSID(f[0])
			}
		case strings.HasPrefix(l, "SSID:"):
			w.SSID = strings.TrimSpace(strings.TrimPrefix(l, "SSID:"))
		case strings.HasPrefix(l, "freq:"):
			if f, err := strconv.ParseFloat(strings.TrimSpace(strings.TrimPrefix(l, "freq:")), 64); err == nil {
				w.FreqMHz = int(f)
				w.Channel, w.Band = channelOf(w.FreqMHz), bandOf(w.FreqMHz)
			}
		case iwSignal.MatchString(l):
			n, _ := strconv.Atoi(iwSignal.FindStringSubmatch(l)[1])
			w.RSSI = intPtr(n)
			w.Signal = intPtr(clampInt(2*(n+100), 0, 100))
		case strings.HasPrefix(l, "rx bitrate:") || strings.HasPrefix(l, "tx bitrate:"):
			if f := strings.Fields(strings.SplitN(l, ":", 2)[1]); len(f) > 0 {
				if v, err := strconv.ParseFloat(f[0], 64); err == nil && (w.LinkMbp == 0 || strings.HasPrefix(l, "rx")) {
					w.LinkMbp = v
				}
			}
		}
	}
	return w
}

// parseProcNetWireless reads the link quality the kernel keeps for every wireless interface in /proc/net/wireless, which needs no tool:
//
//	Inter-| sta-|   Quality        |   Discarded packets               | Missed | WE
//	 face | tus | link level noise |  nwid  crypt   frag  retry   misc | beacon | 22
//	wlan0: 0000   70.  -40.  -256        0      0      0      0      0        0
//
// "level" is the signal in dBm (some drivers report 0-255 units instead, which cannot be read as dBm, so only the quality is used then).
// The name of the network is not in it.
func parseProcNetWireless(s, iface string) *wifiInfo {
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		name, rest, ok := strings.Cut(l, ":")
		if !ok || strings.TrimSpace(name) != iface {
			continue
		}
		f := strings.Fields(rest)
		if len(f) < 3 {
			return nil
		}
		quality, errQ := strconv.ParseFloat(strings.TrimSuffix(f[1], "."), 64)
		level, errL := strconv.ParseFloat(strings.TrimSuffix(f[2], "."), 64)
		w := &wifiInfo{}
		if errL == nil && level < 0 && level >= -120 { // dBm
			w.RSSI = intPtr(int(level))
			w.Signal = intPtr(clampInt(int(2*(level+100)), 0, 100))
		} else if errQ == nil && quality >= 0 { // the usual scale is 0 to 70
			w.Signal = intPtr(clampInt(int(100*quality/70+0.5), 0, 100))
		}
		if w.Signal == nil {
			return nil
		}
		return w
	}
	return nil
}

// nmcli -t -f ACTIVE,SSID,SIGNAL,CHAN,RATE,BSSID dev wifi  (a fallback when iw is not installed). In this terse form a colon inside a value is written \:, so a
// network called "Cafe: Guest" and every address of an access point are one field each. The access point is last, and an older answer without it still reads.
func parseNmcliWifi(s string) *wifiInfo {
	for _, l := range strings.Split(s, "\n") {
		f := splitEscaped(l)
		if len(f) < 5 || f[0] != "yes" {
			continue
		}
		w := &wifiInfo{SSID: f[1]}
		if n, err := strconv.Atoi(f[2]); err == nil {
			w.Signal = intPtr(n)
			w.RSSI = intPtr(n/2 - 100)
		}
		w.Channel, _ = strconv.Atoi(f[3])
		if r := strings.Fields(f[4]); len(r) > 0 {
			w.LinkMbp, _ = strconv.ParseFloat(r[0], 64)
		}
		if len(f) > 5 {
			w.BSSID = normBSSID(f[5])
		}
		return w
	}
	return nil
}

// splitEscaped splits nmcli's terse output at colons that are not escaped, and removes the escapes.
func splitEscaped(l string) []string {
	var out []string
	var cur strings.Builder
	for i := 0; i < len(l); i++ {
		switch {
		case l[i] == '\\' && i+1 < len(l):
			i++
			cur.WriteByte(l[i])
		case l[i] == ':':
			out = append(out, cur.String())
			cur.Reset()
		default:
			cur.WriteByte(l[i])
		}
	}
	return append(out, cur.String())
}

// normBSSID is an access point's address in one form (lower case, colons), or nothing when it is not an address, so two readings of the same one compare equal.
func normBSSID(s string) string {
	s = strings.ToLower(strings.TrimSpace(strings.ReplaceAll(s, "-", ":")))
	if len(s) != 17 {
		return ""
	}
	for i, c := range s {
		if i%3 == 2 {
			if c != ':' {
				return ""
			}
		} else if !strings.ContainsRune("0123456789abcdef", c) {
			return ""
		}
	}
	return s
}

// macOS: airport -I
func parseAirportI(s string) *wifiInfo {
	kv := map[string]string{}
	for _, l := range strings.Split(s, "\n") {
		if i := strings.Index(l, ":"); i > 0 {
			kv[strings.TrimSpace(l[:i])] = strings.TrimSpace(l[i+1:])
		}
	}
	if kv["SSID"] == "" && kv["agrCtlRSSI"] == "" {
		return nil
	}
	w := &wifiInfo{SSID: kv["SSID"], BSSID: normBSSID(kv["BSSID"])}
	if n, err := strconv.Atoi(kv["agrCtlRSSI"]); err == nil {
		w.RSSI = intPtr(n)
		w.Signal = intPtr(clampInt(2*(n+100), 0, 100))
	}
	w.LinkMbp, _ = strconv.ParseFloat(kv["lastTxRate"], 64)
	if c := strings.Fields(strings.ReplaceAll(kv["channel"], ",", " ")); len(c) > 0 {
		w.Channel, _ = strconv.Atoi(c[0])
		if w.Channel > 14 {
			w.Band = "5 GHz"
		} else if w.Channel > 0 {
			w.Band = "2.4 GHz"
		}
	}
	return w
}

// Windows: netsh wlan show interfaces
func parseNetshWlan(s string) *wifiInfo {
	kv := map[string]string{}
	for _, l := range strings.Split(s, "\n") {
		if i := strings.Index(l, ":"); i > 0 {
			k := strings.TrimSpace(l[:i])
			if _, seen := kv[k]; !seen {
				kv[k] = strings.TrimSpace(l[i+1:])
			}
		}
	}
	if !strings.EqualFold(kv["State"], "connected") {
		return nil
	}
	w := &wifiInfo{SSID: kv["SSID"], BSSID: normBSSID(firstOf2(kv["BSSID"], kv["AP BSSID"]))}
	if n, err := strconv.Atoi(strings.TrimSuffix(kv["Signal"], "%")); err == nil {
		w.Signal = intPtr(n)
		w.RSSI = intPtr(n/2 - 100) // Windows reports quality; this is the usual conversion back to dBm
	}
	w.LinkMbp, _ = strconv.ParseFloat(strings.Fields(kv["Receive rate (Mbps)"] + " 0")[0], 64)
	w.Channel, _ = strconv.Atoi(kv["Channel"])
	if w.Channel > 14 {
		w.Band = "5 GHz"
	} else if w.Channel > 0 {
		w.Band = "2.4 GHz"
	}
	return w
}

func firstOf2(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// macOS: route -n get default
func parseDarwinRoute(s string) (gw, iface string) {
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "gateway:") {
			gw = strings.TrimSpace(strings.TrimPrefix(l, "gateway:"))
		}
		if strings.HasPrefix(l, "interface:") {
			iface = strings.TrimSpace(strings.TrimPrefix(l, "interface:"))
		}
	}
	return
}

// Windows: route print -4 0.0.0.0   (Network Destination, Netmask, Gateway, Interface, Metric): the
// lowest metric wins
//
//nolint:unused // kept for the tests that pin the older route-print format
func parseWinRoute(s string) (gw string) {
	best := 1 << 30
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) >= 5 && f[0] == "0.0.0.0" && f[1] == "0.0.0.0" && net.ParseIP(f[2]) != nil {
			if m, err := strconv.Atoi(f[4]); err == nil && m < best {
				best, gw = m, f[2]
			}
		}
	}
	return
}

// macOS: networksetup -listallhardwareports names what each device is ("Wi-Fi", "Thunderbolt
// Ethernet Slot 1", "iPhone USB").
func parseHardwarePorts(s string) map[string]string {
	out := map[string]string{}
	port := ""
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		if v, ok := strings.CutPrefix(l, "Hardware Port:"); ok {
			port = strings.TrimSpace(v)
		} else if v, ok := strings.CutPrefix(l, "Device:"); ok && port != "" {
			out[strings.TrimSpace(v)] = port
			port = ""
		}
	}
	return out
}

func kindOfPort(port string) string {
	l := strings.ToLower(port)
	switch {
	case strings.Contains(l, "wi-fi") || strings.Contains(l, "wifi") || strings.Contains(l, "airport"):
		return "wifi"
	case strings.Contains(l, "iphone") || strings.Contains(l, "ipad") || strings.Contains(l, "cellular") || strings.Contains(l, "modem") || strings.Contains(l, "wwan"):
		return "cellular"
	case strings.Contains(l, "bluetooth") || strings.Contains(l, "bridge") || strings.Contains(l, "vpn"):
		return "other"
	}
	return "ethernet"
}

// macOS 14.4 removed the airport tool; system_profiler still reports the link: channel, signal and
// noise, and transmit rate.
func parseSystemProfilerWifi(raw []byte, iface string) *wifiInfo {
	var d struct {
		Data []struct {
			Ifaces []struct {
				Name string `json:"_name"`
				Cur  *struct {
					Name    string  `json:"_name"`
					Channel string  `json:"spairport_network_channel"`
					Rate    float64 `json:"spairport_network_rate"`
					SigNoi  string  `json:"spairport_signal_noise"`
				} `json:"spairport_current_network_information"`
			} `json:"spairport_airport_interfaces"`
		} `json:"SPAirPortDataType"`
	}
	if json.Unmarshal(raw, &d) != nil {
		return nil
	}
	for _, g := range d.Data {
		for _, i := range g.Ifaces {
			if i.Cur == nil || (iface != "" && i.Name != iface) {
				continue
			}
			w := &wifiInfo{LinkMbp: i.Cur.Rate}
			if i.Cur.Name != "" && !strings.Contains(i.Cur.Name, "redacted") { // macOS hides the name without Location Services permission
				w.SSID = i.Cur.Name
			}
			if m := regexp.MustCompile(`(-?\d+)\s*dBm`).FindStringSubmatch(i.Cur.SigNoi); m != nil {
				n, _ := strconv.Atoi(m[1])
				w.RSSI = intPtr(n)
				w.Signal = intPtr(clampInt(2*(n+100), 0, 100))
			}
			if m := regexp.MustCompile(`^(\d+)`).FindStringSubmatch(i.Cur.Channel); m != nil {
				w.Channel, _ = strconv.Atoi(m[1])
			}
			switch {
			case strings.Contains(i.Cur.Channel, "6GHz"):
				w.Band = "6 GHz"
			case strings.Contains(i.Cur.Channel, "5GHz"):
				w.Band = "5 GHz"
			case strings.Contains(i.Cur.Channel, "2GHz"), strings.Contains(i.Cur.Channel, "2.4GHz"):
				w.Band = "2.4 GHz"
			}
			return w
		}
	}
	return nil
}

var topCPU = regexp.MustCompile(`CPU usage:.*?([\d.]+)% idle`)

// parseTopCPU reads the CPU line of top. top prints one for every sample, and the first has nothing to compare with: it reports the machine
// as 100% busy (a real macOS runner showed exactly that), so the reading is the LAST one, taken a second after the first.
func parseTopCPU(s string) *float64 {
	all := topCPU.FindAllStringSubmatch(s, -1)
	if len(all) == 0 {
		return nil
	}
	if idle, err := strconv.ParseFloat(all[len(all)-1][1], 64); err == nil {
		return f64Ptr(round1(100 - idle))
	}
	return nil
}

var pageRe = regexp.MustCompile(`Pages (free|inactive|speculative):\s+(\d+)`)
var pageSize = regexp.MustCompile(`page size of (\d+) bytes`)

// macOS vm_stat plus hw.memsize: memory in use is total minus free, inactive and speculative pages.
func parseVMStat(vm string, total float64) *float64 {
	ps := 4096.0
	if m := pageSize.FindStringSubmatch(vm); m != nil {
		ps, _ = strconv.ParseFloat(m[1], 64)
	}
	var free float64
	for _, m := range pageRe.FindAllStringSubmatch(vm, -1) {
		n, _ := strconv.ParseFloat(m[2], 64)
		free += n * ps
	}
	if total <= 0 || free <= 0 {
		return nil
	}
	return f64Ptr(round1(100 * (1 - free/total)))
}

var pmset = regexp.MustCompile(`(\d+)%;\s*(charging|discharging|charged|finishing charge|AC attached)`)

func parsePmset(s string) (pct *int, charging *bool) {
	if m := pmset.FindStringSubmatch(s); m != nil {
		n, _ := strconv.Atoi(m[1])
		switch { // the first line says where the power comes from; it is the answer whatever the battery is doing
		case strings.Contains(s, "'AC Power'"):
			return intPtr(n), boolPtr(true)
		case strings.Contains(s, "'Battery Power'"):
			return intPtr(n), boolPtr(false)
		}
		return intPtr(n), boolPtr(m[2] == "charging" || m[2] == "finishing charge" || m[2] == "AC attached" || m[2] == "charged")
	}
	return nil, nil
}

func parseProcStat(s string) (idle, total float64, ok bool) {
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) > 5 && f[0] == "cpu" {
			for i, v := range f[1:] {
				n, _ := strconv.ParseFloat(v, 64)
				total += n
				if i == 3 || i == 4 { // idle and iowait
					idle += n
				}
			}
			return idle, total, true
		}
	}
	return 0, 0, false
}

func parseMeminfo(s string) *float64 {
	var total, avail float64
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		n, _ := strconv.ParseFloat(f[1], 64)
		switch f[0] {
		case "MemTotal:":
			total = n
		case "MemAvailable:":
			avail = n
		}
	}
	if total <= 0 || avail <= 0 {
		return nil
	}
	return f64Ptr(round1(100 * (1 - avail/total)))
}

var vpnNames = regexp.MustCompile(`(?i)^(tun\d*|tap\d*|wg\d*|ppp\d*|ipsec\d*|utun\d+|gpd\d*|zt\w*|tailscale\d*|nordlynx|proton\d*)$|vpn|anyconnect|globalprotect|wireguard|forticlient|pulse|openvpn|zerotier`)

func vpnInterface(names []string) string {
	for _, n := range names {
		if vpnNames.MatchString(n) {
			return n
		}
	}
	return ""
}

func netTypeFor(iface string, wireless bool) string {
	l := strings.ToLower(iface)
	switch {
	case wireless || strings.HasPrefix(l, "wl") || strings.Contains(l, "wi-fi") || strings.Contains(l, "wifi") || strings.Contains(l, "wlan"):
		return "wifi"
	case strings.HasPrefix(l, "ww") || strings.HasPrefix(l, "rmnet") || strings.Contains(l, "cellular") || strings.Contains(l, "mobile"):
		return "cellular"
	case strings.HasPrefix(l, "en") || strings.HasPrefix(l, "eth") || strings.Contains(l, "ethernet"):
		return "ethernet"
	}
	return "other"
}

// ---- collectors ----

type collectors struct {
	route func(ctx context.Context) routes
	// network is a fuller answer than route: the way out, the VPN on top of it, and every adapter that is up. Where it is set it is used.
	network func(ctx context.Context) (routes, []adapterInfo, []string)
	wifi    func(ctx context.Context, iface string) *wifiInfo
	cpu     func(ctx context.Context) *float64
	mem     func(ctx context.Context) *float64
	battery func(ctx context.Context) (*int, *bool)
	uptime  func() int64
	ifaces  func() []string
	ping    func(ctx context.Context, host string) (rtt, loss *float64)
	dns     func(ctx context.Context, name string) (ms *float64, errMsg string)
}

func sh(ctx context.Context, name string, args ...string) string {
	c, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	out, _ := exec.CommandContext(c, name, args...).Output()
	return string(out)
}

func readFile(p string) string { b, _ := os.ReadFile(p); return string(b) }

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func osCollectors() collectors {
	c := collectors{
		ifaces: func() []string {
			var up []string
			ifs, _ := net.Interfaces()
			for _, i := range ifs {
				if i.Flags&net.FlagUp != 0 && i.Flags&net.FlagLoopback == 0 {
					up = append(up, i.Name)
				}
			}
			return up
		},
		ping: func(ctx context.Context, host string) (*float64, *float64) {
			o := runPing(ctx, Check{Target: host, Config: map[string]any{"count": float64(3)}})
			var d struct {
				Avg  float64 `json:"avg_ms"`
				Loss float64 `json:"loss_pct"`
				Recv int     `json:"received"`
			}
			if len(o.Result.Data) == 0 || json.Unmarshal(o.Result.Data, &d) != nil {
				return nil, nil
			}
			if d.Recv == 0 {
				return nil, f64Ptr(100)
			}
			return f64Ptr(round1(d.Avg)), f64Ptr(d.Loss)
		},
		dns: func(ctx context.Context, name string) (*float64, string) {
			start := time.Now()
			cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			if _, err := net.DefaultResolver.LookupHost(cctx, name); err != nil {
				return nil, err.Error()
			}
			return f64Ptr(round1(float64(time.Since(start)) / float64(time.Millisecond))), ""
		},
	}
	switch runtime.GOOS {
	case "linux":
		c.route = func(ctx context.Context) routes {
			isVPN := func(ifc string) bool {
				_, tun := os.Stat("/sys/class/net/" + ifc + "/tun_flags")
				return vpnNames.MatchString(ifc) || tun == nil
			}
			r := chooseRoutes(parseProcNetRoutes(readFile("/proc/net/route"), isVPN))
			if r.Primary.Iface != "" {
				_, werr := os.Stat("/sys/class/net/" + r.Primary.Iface + "/wireless")
				r.Primary.Kind = netTypeFor(r.Primary.Iface, werr == nil)
			}
			return r
		}
		c.wifi = func(ctx context.Context, iface string) *wifiInfo {
			if w := parseIwLink(sh(ctx, "iw", "dev", iface, "link")); w != nil {
				return w
			}
			if w := parseNmcliWifi(sh(ctx, "nmcli", "-t", "-f", "ACTIVE,SSID,SIGNAL,CHAN,RATE,BSSID", "dev", "wifi")); w != nil {
				return w
			}
			// neither tool is there (a minimal install, a laptop without NetworkManager): the kernel still says how good the link is
			return parseProcNetWireless(readFile("/proc/net/wireless"), iface)
		}
		c.cpu = func(ctx context.Context) *float64 {
			i1, t1, ok := parseProcStat(readFile("/proc/stat"))
			if !ok {
				return nil
			}
			time.Sleep(400 * time.Millisecond)
			i2, t2, ok := parseProcStat(readFile("/proc/stat"))
			if !ok || t2 <= t1 {
				return nil
			}
			return f64Ptr(round1(100 * (1 - (i2-i1)/(t2-t1))))
		}
		c.mem = func(ctx context.Context) *float64 { return parseMeminfo(readFile("/proc/meminfo")) }
		c.uptime = func() int64 {
			f := strings.Fields(readFile("/proc/uptime"))
			n, _ := strconv.ParseFloat(strings.Join(f[:min(1, len(f))], ""), 64)
			return int64(n)
		}
		c.battery = func(ctx context.Context) (*int, *bool) {
			m, _ := filepath.Glob("/sys/class/power_supply/BAT*/capacity")
			if len(m) == 0 {
				return nil, nil
			}
			n, err := strconv.Atoi(strings.TrimSpace(readFile(m[0])))
			if err != nil {
				return nil, nil
			}
			st := strings.TrimSpace(readFile(filepath.Join(filepath.Dir(m[0]), "status")))
			return intPtr(n), boolPtr(st == "Charging" || st == "Full" || st == "Not charging") // "Not charging": plugged in, held below full to spare the battery
		}
	case "darwin":
		c = darwinCollectors(c, sh, fileExists)
	case "windows":
		c = windowsCollectors(c, sh, winNative)
	}
	return c
}

// probeGateway measures the first hop. A ping is best; machines that do not let a program send one
// (no raw socket
// permission, a locked-down Windows) get a TCP connect instead: an answer or a refusal both prove
// the gateway is there and give the round trip.
func (c collectors) probeGateway(ctx context.Context, ip string) (rtt, loss *float64, probe string) {
	if c.ping != nil {
		// 100% loss may only mean the gateway ignores pings, so that case gets a second opinion
		// over TCP.
		if r, l := c.ping(ctx, ip); r != nil || (l != nil && *l < 100) {
			return r, l, "icmp"
		}
	}
	var sum float64
	got, tries := 0, 4
	for i := 0; i < tries; i++ {
		for _, port := range []string{"53", "80", "443"} {
			start := time.Now()
			cx, cancel := context.WithTimeout(ctx, 700*time.Millisecond)
			conn, err := (&net.Dialer{}).DialContext(cx, "tcp", net.JoinHostPort(ip, port))
			cancel()
			el := float64(time.Since(start)) / float64(time.Millisecond)
			if err == nil {
				conn.Close()
			}
			if err == nil || strings.Contains(strings.ToLower(err.Error()), "refused") {
				sum += el
				got++
				break
			}
		}
	}
	lp := round1(100 * float64(tries-got) / float64(tries))
	if got == 0 {
		return nil, f64Ptr(100), "tcp"
	}
	return f64Ptr(round1(sum / float64(got))), f64Ptr(lp), "tcp"
}

func (c collectors) sample(ctx context.Context, dnsProbe string) EndpointSample {
	s := EndpointSample{TS: time.Now().UTC()}
	var wg sync.WaitGroup
	run := func(f func()) { wg.Add(1); go func() { defer wg.Done(); f() }() }
	names := c.ifaces()
	s.VPNIface = vpnInterface(names)
	s.VPN = s.VPNIface != ""
	var ri, vpn routeInfo
	haveRoutes := c.route != nil || c.network != nil
	if haveRoutes {
		var r routes
		if c.network != nil {
			var ads []adapterInfo
			r, ads, _ = c.network(ctx)
			if len(ads) > 12 {
				ads = ads[:12]
			}
			s.Adapters = ads
		} else {
			r = c.route(ctx)
		}
		ri, vpn = r.Primary, r.VPN
		// With the routes known, a VPN is one that carries traffic or is a VPN adapter that is up:
		// not merely an interface named
		// like one (macOS always has several utun interfaces).
		s.VPNIface, s.VPN = vpn.Iface, vpn.Iface != ""
	}
	if !haveRoutes || (ri.Iface == "" && ri.IP != "" && ri.Kind == "") { // nothing told us the interface: the first usable one stands in
		for _, n := range names {
			if !vpnNames.MatchString(n) {
				ri.Iface = n
				break
			}
		}
		if ri.Kind == "" && ri.Iface != "" {
			_, werr := os.Stat("/sys/class/net/" + ri.Iface + "/wireless")
			ri.Kind = netTypeFor(ri.Iface, werr == nil)
		}
	}
	switch {
	case ri.IP == "" && ri.Iface == "" && haveRoutes:
		s.Net = epNet{Type: "none"} // no default route: the machine has no way out, which is a finding, not a gap
	default:
		s.Net = epNet{Iface: ri.Iface, Type: ri.Kind}
	}
	if c.network == nil && haveRoutes {
		s.Adapters = genericAdapters(upInterfaces(), ri, vpn, func(name string) bool {
			if runtime.GOOS != "linux" {
				return false
			}
			_, err := os.Stat("/sys/class/net/" + name + "/wireless")
			return err == nil
		})
	}
	if ri.IP != "" {
		s.Gateway = &gwInfo{IP: ri.IP, Iface: ri.Iface}
		run(func() { s.Gateway.RTTMs, s.Gateway.LossPct, s.Gateway.Probe = c.probeGateway(ctx, ri.IP) })
	}
	if vpn.IP != "" {
		s.VPNGateway = &gwInfo{IP: vpn.IP, Iface: vpn.Iface}
		run(func() { s.VPNGateway.RTTMs, s.VPNGateway.LossPct, s.VPNGateway.Probe = c.probeGateway(ctx, vpn.IP) })
	}
	if c.wifi != nil && s.Net.Type == "wifi" { // the link details belong to the interface the traffic uses, not to any Wi-Fi card that happens to be on
		run(func() {
			if w := c.wifi(ctx, ri.Iface); w != nil {
				s.Wifi = w
			}
		})
	}
	if c.dns != nil && dnsProbe != "" {
		run(func() { s.DNSMs, s.DNSError = c.dns(ctx, dnsProbe) })
	}
	if c.cpu != nil {
		run(func() { s.CPUPct = c.cpu(ctx) })
	}
	if c.mem != nil {
		run(func() { s.MemPct = c.mem(ctx) })
	}
	if c.battery != nil {
		run(func() { s.Battery, s.Charging = c.battery(ctx) })
	}
	if c.uptime != nil {
		s.UptimeS = c.uptime()
	}
	wg.Wait()
	return s
}

// ---- the loop ----

type endpointState struct {
	ControlURL string `json:"control_url"`
	DeviceID   string `json:"device_id"`
	Token      string `json:"token"`
}

func endpointStatePath() string {
	if p := os.Getenv("ENDPOINT_STATE"); p != "" {
		return p
	}
	d, err := os.UserConfigDir()
	if err != nil {
		d = "."
	}
	return filepath.Join(d, "vantageprobe", "endpoint.json")
}

type endpointAgent struct {
	url          string
	state        endpointState
	statePth     string
	client       *http.Client
	col          collectors
	enroll       string
	pendingS     []EndpointSample
	pendingR     []EndpointResult
	tests        []endpointTest
	lastRun      map[string]time.Time
	traceMu      sync.Mutex
	lastTrace    map[string]time.Time // when each test's route was last traced
	interval     time.Duration
	dnsProbe     string
	hwSent       time.Time // when the facts about the machine were last delivered
	obsMu        sync.Mutex
	observe      []string    // the domains the team chose: all the extension may report on
	pendingA     []appMinute // what the extension reported and the control plane has not yet had
	power        powerPlan   // the newest sample's power state (endpointpower.go)
	batterySaver bool
	lowBattery   int
}

func (e *endpointAgent) post(ctx context.Context, path string, in, out any, token string) (int, error) {
	b, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, "POST", e.url+path, bytes.NewReader(b))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := e.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == 200 && out != nil {
		return 200, json.NewDecoder(resp.Body).Decode(out)
	}
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
	if resp.StatusCode >= 400 {
		return resp.StatusCode, fmt.Errorf("%d %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return resp.StatusCode, nil
}

func (e *endpointAgent) ensureEnrolled(ctx context.Context) error {
	if e.state.Token != "" && e.state.ControlURL == e.url {
		return nil
	}
	if e.enroll == "" {
		return errors.New("this device is not enrolled: set ENROLL_TOKEN (a team enrollment token) and CONTROL_URL once")
	}
	host, _ := os.Hostname()
	dev := map[string]any{"hostname": host, "os": runtime.GOOS, "arch": runtime.GOARCH, "version": version}
	if getenv("ENDPOINT_REPORT_USER", "true") != "false" {
		if u, err := user.Current(); err == nil {
			dev["username"] = u.Username
		}
	}
	var out struct {
		DeviceID string `json:"device_id"`
		Token    string `json:"token"`
	}
	if _, err := e.post(ctx, "/api/v1/endpoint/enroll", map[string]any{"enroll_token": e.enroll, "device": dev}, &out, ""); err != nil {
		return fmt.Errorf("enrolling: %w", err)
	}
	e.state = endpointState{ControlURL: e.url, DeviceID: out.DeviceID, Token: out.Token}
	_ = os.MkdirAll(filepath.Dir(e.statePth), 0o700)
	if err := os.WriteFile(e.statePth, mustJSON(e.state), 0o600); err == nil {
		restrictToOwner(e.statePth)
	} else {
		log.Printf("could not save the device token to %s: %v (this device will enroll again on restart)", e.statePth, err)
	}
	log.Printf("enrolled as device %s", out.DeviceID)
	return nil
}

func (e *endpointAgent) runDueTests(ctx context.Context) {
	var wg sync.WaitGroup
	sem := make(chan struct{}, 3)
	var mu sync.Mutex
	for _, t := range e.tests {
		every := e.power.stretch(time.Duration(max(30, t.Interval)) * time.Second)
		if time.Since(e.lastRun[t.ID]) < every-2*time.Second {
			continue
		}
		e.lastRun[t.ID] = time.Now()
		wg.Add(1)
		sem <- struct{}{}
		go func(t endpointTest) {
			defer wg.Done()
			defer func() { <-sem }()
			timeout := time.Duration(clampInt(t.Timeout, 5, 60)) * time.Second
			c, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			start := time.Now()
			var out runOutput
			chk := Check{Type: t.Type, Target: t.Target, Config: t.Config, Slug: t.ID}
			switch t.Type {
			case "http":
				out = runHTTP(c, chk)
			case "tcp":
				out = runTCP(c, chk)
			case "dns":
				out = runDNS(c, chk)
			case "ping":
				out = runPing(c, chk)
			case "ssl":
				out = runSSL(c, chk)
			default:
				out = failed(fmt.Errorf("endpoints cannot run %q tests", t.Type))
			}
			r := EndpointResult{TestID: t.ID, TS: start.UTC(), Status: out.Result.Status, DurationMs: out.Result.DurationMs, Error: out.Result.Error, Steps: out.Result.Steps}
			if len(out.Result.Data) < 4000 {
				r.Data = out.Result.Data
			}
			// the route to the app: now and then, and soon after a failure
			failedNow := out.Result.Status != "passed"
			if host := traceHostFor(t); host != "" && e.power.traceAllowed(failedNow) && e.traceDue(t.ID, failedNow) {
				r.Hops = traceToApp(ctx, host)
			}
			mu.Lock()
			e.pendingR = append(e.pendingR, r)
			mu.Unlock()
		}(t)
	}
	wg.Wait()
}

// tick collects one sample, runs the tests that are due, and reports everything not yet delivered.
func (e *endpointAgent) tick(ctx context.Context) error {
	if err := e.ensureEnrolled(ctx); err != nil {
		return err
	}
	s := e.col.sample(ctx, e.dnsProbe)
	e.setPower(s)
	e.pendingS = append(e.pendingS, s)
	e.runDueTests(ctx)
	if len(e.pendingS) > 120 { // a laptop that was asleep or offline keeps the most recent two hours, not everything
		e.pendingS = e.pendingS[len(e.pendingS)-120:]
	}
	if len(e.pendingR) > 600 {
		e.pendingR = e.pendingR[len(e.pendingR)-600:]
	}
	var resp checkinResponse
	body := map[string]any{"samples": e.pendingS, "results": e.pendingR, "agent_usage": selfMeter.report(),
		"power": map[string]any{"state": e.power.State, "interval_s": int(e.power.stretch(e.interval).Seconds())}}
	apps := e.takeObserved()
	if len(apps) > 0 {
		body["apps"] = apps
	}
	sendingHW := hardwareDue(e.hwSent, time.Now())
	if sendingHW {
		if h := collectHardware(ctx); h != nil {
			body["hardware"] = h
		} else {
			sendingHW = false
		}
	}
	code, err := e.post(ctx, "/api/v1/endpoint/checkin", body, &resp, e.state.Token)
	if err != nil {
		if code == 401 || code == 403 { // revoked or the device was removed: forget the token so a new enrollment can happen
			e.state.Token = ""
			_ = os.Remove(e.statePth)
		}
		return err
	}
	e.pendingS, e.pendingR = nil, nil
	e.sentObserved(len(apps))
	e.setObserve(resp.Observe) // the domains to watch now, and nothing is kept for one that was taken off the list
	if sendingHW {
		e.hwSent = time.Now()
	}
	e.tests = resp.Tests
	if resp.Interval >= 10 {
		e.interval = time.Duration(resp.Interval) * time.Second
	}
	// The name to time DNS with comes from the control plane (ENDPOINT_DNS_PROBE there), so the first sample, taken before it has been asked,
	// does not time one: on a network where outside names do not resolve it would record a failure on every enrollment. A control plane that
	// does not say keeps what this agent has always used.
	if resp.DNSProbe != "" {
		e.dnsProbe = resp.DNSProbe
	} else if e.dnsProbe == "" {
		e.dnsProbe = "example.com"
	}
	return nil
}

func runEndpointMode(ctx context.Context) error {
	cu := strings.TrimRight(os.Getenv("CONTROL_URL"), "/")
	if cu == "" {
		return errors.New("CONTROL_URL is required")
	}
	e := &endpointAgent{url: cu, statePth: endpointStatePath(), enroll: os.Getenv("ENROLL_TOKEN"), client: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: &tls.Config{RootCAs: trustPool()}}},
		col: osCollectors(), lastRun: map[string]time.Time{}, interval: time.Duration(envInt("ENDPOINT_INTERVAL_SECONDS", 60)) * time.Second, dnsProbe: getenv("ENDPOINT_DNS_PROBE", ""),
		batterySaver: getenv("ENDPOINT_BATTERY_SAVER", "true") != "false", lowBattery: clampInt(envInt("ENDPOINT_LOW_BATTERY_PCT", 20), 1, 99)}
	if b, err := os.ReadFile(e.statePth); err == nil {
		_ = json.Unmarshal(b, &e.state)
	}
	log.Printf("endpoint agent %s on %s/%s; control plane %s", version, runtime.GOOS, runtime.GOARCH, cu)
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	if updateEnabled() {
		go updateLoop(ctx, &http.Client{Transport: e.client.Transport}, stop) // no overall timeout: the download is bounded by the context   // after an update the context ends, this function returns and the supervisor starts the new binary
	}
	wake := make(chan struct{}, 1)
	go e.watchNetwork(ctx, wake)
	e.startBridge(ctx)
	fails := 0
	for {
		if err := e.tick(ctx); err != nil {
			fails++
			log.Printf("check-in failed (%d): %v", fails, err)
			if strings.Contains(err.Error(), "not enrolled") {
				return err
			}
		} else {
			fails = 0
		}
		wait := e.power.stretch(e.interval)
		if fails > 0 { // back off while the control plane is unreachable, up to five minutes
			wait = time.Duration(min(300, 15<<min(fails, 5))) * time.Second
			if wait < e.power.stretch(e.interval) {
				wait = e.power.stretch(e.interval)
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-wake: // the network changed: report it now, not at the next interval
			if fails == 0 {
				time.Sleep(3 * time.Second) // let DHCP and the Wi-Fi association settle before measuring
			}
		case <-time.After(wait):
		}
	}
}

// watchNetwork notices a change of the way out (unplugging a cable, joining another Wi-Fi, a VPN
// coming up) within seconds and wakes the loop.
func (e *endpointAgent) watchNetwork(ctx context.Context, wake chan<- struct{}) {
	if e.col.route == nil {
		return
	}
	key := func() string {
		addrs, _ := net.InterfaceAddrs()
		parts := make([]string, 0, len(addrs))
		for _, a := range addrs {
			parts = append(parts, a.String())
		}
		sort.Strings(parts)
		k := strings.Join(e.col.ifaces(), ",") + "|" + strings.Join(parts, ",")
		if runtime.GOOS != "windows" { // reading the route is cheap here; on Windows it is a PowerShell start, so the addresses stand in for it
			r := e.col.route(ctx)
			k += "|" + r.Primary.Kind + "|" + r.Primary.Iface + "|" + r.Primary.IP + "|" + r.VPN.Iface
		}
		return k
	}
	last := key()
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
		if k := key(); k != last {
			last = k
			select {
			case wake <- struct{}{}:
			default:
			}
		}
	}
}

// applyEndpointArgs reads the flags of `vantageprobe-agent endpoint` and puts them where the endpoint
// mode reads its settings, so a person
// can run one command instead of setting AGENT_MODE, CONTROL_URL and ENROLL_TOKEN. A flag wins over
// an existing variable.
func applyEndpointArgs(args []string) error {
	fs := flag.NewFlagSet("endpoint", flag.ContinueOnError)
	url := fs.String("control-url", "", "address of the VantageProbe control plane, for example https://vantageprobe.example.com")
	tok := fs.String("enroll-token", "", "the team enrollment token (Endpoints, Enroll devices); only needed the first time")
	noUpdate := fs.Bool("no-auto-update", false, "do not replace this program with newer releases")
	interval := fs.Int("interval", 0, "seconds between samples (default 60; the control plane can set it per device)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	set := func(k, v string) {
		if v != "" {
			os.Setenv(k, v)
		}
	}
	set("CONTROL_URL", *url)
	set("ENROLL_TOKEN", *tok)
	if *noUpdate {
		os.Setenv("AUTO_UPDATE", "false")
	}
	if *interval > 0 {
		os.Setenv("ENDPOINT_INTERVAL_SECONDS", strconv.Itoa(*interval))
	}
	if os.Getenv("CONTROL_URL") == "" {
		return errors.New("--control-url is required (or set CONTROL_URL)")
	}
	return nil
}
