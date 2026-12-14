package main

import (
	"context"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// adapterInfo is one network adapter that is up, as the machine describes it. The control plane shows the list on the device page so a
// person can see what the machine is connected through, instead of the agent guessing one answer and hiding the rest.
type adapterInfo struct {
	Name    string   `json:"name"`
	Desc    string   `json:"desc,omitempty"`
	Kind    string   `json:"kind"`           // wifi | ethernet | cellular | vpn | virtual | other
	Role    string   `json:"role,omitempty"` // main: the connection the machine's traffic leaves through; tunnel: the VPN on top of it
	IPv4    []string `json:"ipv4,omitempty"`
	Gateway string   `json:"gateway,omitempty"`
	SSID    string   `json:"ssid,omitempty"`
	Signal  *int     `json:"signal_pct,omitempty"`
}

// mediumKind reads what Windows says an adapter is. NdisPhysicalMedium is the number the driver reports (9 for 802.11, 14 for 802.3,
// 8 for a mobile broadband modem) and does not depend on the language of the system; PhysicalMediaType is the same thing as text.
func mediumKind(ndis, phys string) string {
	switch strings.TrimSpace(ndis) {
	case "9", "1":
		return "wifi"
	case "14":
		return "ethernet"
	case "8":
		return "cellular"
	}
	switch m := strings.ToLower(phys); {
	case strings.Contains(m, "802.11"):
		return "wifi"
	case strings.Contains(m, "802.3"):
		return "ethernet"
	case strings.Contains(m, "wireless wan") || strings.Contains(m, "wwan"):
		return "cellular"
	}
	return ""
}

var wifiWords = regexp.MustCompile(`(?i)wi-?fi|wireless|802\.11|wlan`)

// classifyWindowsAdapter says what an adapter is. A VPN client's adapter reports itself as Ethernet (AnyConnect's does), so the VPN test
// comes first; after it, a driver that is not a hardware interface is virtual (Hyper-V, VMware, WSL, loopback pseudo adapters).
func classifyWindowsAdapter(name, desc, ndis, phys, hardware string) string {
	if isVPNAdapter(name, desc) {
		return "vpn"
	}
	if k := mediumKind(ndis, phys); k == "wifi" || k == "cellular" {
		return k
	}
	if strings.EqualFold(strings.TrimSpace(hardware), "false") {
		return "virtual"
	}
	if k := mediumKind(ndis, phys); k != "" {
		return k
	}
	if wifiWords.MatchString(name) || wifiWords.MatchString(desc) {
		return "wifi"
	}
	return "other"
}

// winAdapterScript lists every adapter that is up, with its addresses and its default gateway, one per line:
// "N|name|description|ndis medium|medium text|hardware|addresses|gateway".
const winAdapterScript = "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { $i = $_; " +
	"$ip = (Get-NetIPAddress -InterfaceIndex $i.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress }) -join ','; " +
	"$gw = (Get-NetRoute -InterfaceIndex $i.ifIndex -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -First 1).NextHop; " +
	"\"N|$($i.Name)|$($i.InterfaceDescription)|$($i.NdisPhysicalMedium)|$($i.PhysicalMediaType)|$($i.HardwareInterface)|$ip|$gw\" }"

func parseWinAdapterList(s string) []adapterInfo {
	var out []adapterInfo
	for _, l := range strings.Split(s, "\n") {
		f := strings.Split(strings.TrimSpace(l), "|")
		if len(f) < 8 || f[0] != "N" {
			continue
		}
		a := adapterInfo{Name: f[1], Desc: f[2], Kind: classifyWindowsAdapter(f[1], f[2], f[3], f[4], f[5])}
		for _, ip := range strings.Split(f[6], ",") {
			if p := net.ParseIP(strings.TrimSpace(ip)); p != nil && p.To4() != nil && !p.IsLinkLocalUnicast() {
				a.IPv4 = append(a.IPv4, p.String())
			}
		}
		if p := net.ParseIP(strings.TrimSpace(f[7])); p != nil && !p.IsUnspecified() {
			a.Gateway = p.String()
		}
		out = append(out, a)
	}
	return out
}

// parseRoutePrint reads the default routes out of `route print -4`, which needs no PowerShell and works on locked-down machines:
// "Network Destination  Netmask  Gateway  Interface  Metric" with the interface as the address the machine has on it.
func parseRoutePrint(s string) []struct {
	Gateway, InterfaceIP string
	Metric               int
	Split                bool // one of the two halves a VPN client installs in place of a default route
} {
	type row = struct {
		Gateway, InterfaceIP string
		Metric               int
		Split                bool
	}
	var out []row
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) < 5 || net.ParseIP(f[0]) == nil || net.ParseIP(f[3]) == nil {
			continue
		}
		split := (f[0] == "0.0.0.0" && f[1] == "128.0.0.0") || (f[0] == "128.0.0.0" && f[1] == "128.0.0.0")
		if (f[0] != "0.0.0.0" || f[1] != "0.0.0.0") && !split {
			continue
		}
		gw := ""
		if p := net.ParseIP(f[2]); p != nil && f[2] != "0.0.0.0" {
			gw = f[2]
		}
		m, err := strconv.Atoi(f[4])
		if err != nil {
			continue
		}
		out = append(out, row{gw, f[3], m, split})
	}
	return out
}

// parseNetshWlanNames returns the names of the Wi-Fi adapters that are connected, with the network each is on.
func parseNetshWlanConnected(s string) map[string]*wifiInfo {
	out := map[string]*wifiInfo{}
	var name string
	var block []string
	flush := func() {
		if name == "" {
			return
		}
		if w := parseNetshWlan(strings.Join(block, "\n")); w != nil && w.SSID != "" {
			out[name] = w
		}
	}
	for _, l := range strings.Split(strings.ReplaceAll(s, "\r", ""), "\n") {
		t := strings.TrimSpace(l)
		if k, v, ok := strings.Cut(t, ":"); ok && strings.EqualFold(strings.TrimSpace(k), "Name") {
			flush()
			name, block = strings.TrimSpace(v), nil
		}
		block = append(block, l)
	}
	flush()
	return out
}

// parseIpconfigDescriptions maps an adapter's name to its description from `ipconfig /all` (English headings). It is only a fallback for a
// machine where PowerShell cannot be used, to learn that "Ethernet 2" is a Cisco AnyConnect adapter.
func parseIpconfigDescriptions(s string) map[string]string {
	out := map[string]string{}
	head := regexp.MustCompile(`^\S.*adapter (.+):\s*$`)
	var name string
	for _, l := range strings.Split(strings.ReplaceAll(s, "\r", ""), "\n") {
		if m := head.FindStringSubmatch(l); m != nil {
			name = strings.TrimSpace(m[1])
			continue
		}
		if name != "" {
			if k, v, ok := strings.Cut(strings.TrimSpace(l), ":"); ok && strings.HasPrefix(strings.TrimSpace(k), "Description") {
				out[name] = strings.TrimSpace(v)
			}
		}
	}
	return out
}

// winRaw is everything the Windows decision is made from. The diagnose command prints it, so a wrong answer can be traced to its input.
type winRaw struct {
	Adapters   string // winAdapterScript
	Routes     string // winRoutesScript
	RoutePrint string // route print -4
	Ipconfig   string // ipconfig /all
	Netsh      string // netsh wlan show interfaces
	LocalIPs   map[string]string
}

// decideWindows works out the way out of a Windows machine, the VPN on top of it and every adapter that is up. PowerShell is the best
// source; when it gives nothing (a machine that blocks it) the same is worked out from `route print`, the addresses the machine has, and
// netsh, which have no such restriction. In no case is a connection type guessed from an adapter name: what cannot be told is "other".
func decideWindows(raw winRaw) (routes, []adapterInfo, []string) {
	var why []string
	ads := parseWinAdapterList(raw.Adapters)
	cands, vpnAd := parseWinRoutes(raw.Routes)
	wifi := parseNetshWlanConnected(raw.Netsh)

	if len(ads) == 0 && len(cands) == 0 {
		why = append(why, "PowerShell gave no adapters or routes (blocked or restricted?): using route print, the machine's addresses, ipconfig and netsh instead")
		desc := parseIpconfigDescriptions(raw.Ipconfig)
		byIP := map[string]string{}
		for ip, n := range raw.LocalIPs {
			byIP[ip] = n
		}
		for _, r := range parseRoutePrint(raw.RoutePrint) {
			name := byIP[r.InterfaceIP]
			if name == "" {
				continue
			}
			kind := "other"
			switch {
			case wifi[name] != nil:
				kind = "wifi"
			case isVPNAdapter(name, desc[name]):
				kind = "vpn"
			case wifiWords.MatchString(name + " " + desc[name]):
				kind = "wifi"
			}
			ip := r.Gateway
			cands = append(cands, routeCand{routeInfo{IP: ip, Iface: name, Kind: kind}, r.Metric, kind == "vpn", false})
		}
		seen := map[string]bool{}
		for ip, name := range byIP {
			if seen[name] {
				continue
			}
			seen[name] = true
			kind := "other"
			switch {
			case wifi[name] != nil:
				kind = "wifi"
			case isVPNAdapter(name, desc[name]):
				kind = "vpn"
			case wifiWords.MatchString(name + " " + desc[name]):
				kind = "wifi"
			}
			ads = append(ads, adapterInfo{Name: name, Desc: desc[name], Kind: kind, IPv4: []string{ip}})
		}
	}

	// the kind of each route is what the adapter turned out to be
	kinds := map[string]string{}
	virtual := map[string]bool{}
	for _, a := range ads {
		kinds[a.Name] = a.Kind
		virtual[a.Name] = a.Kind == "virtual"
	}
	for i := range cands {
		if k := kinds[cands[i].Iface]; k != "" && k != "vpn" {
			cands[i].Kind = k
			cands[i].Virtual = k == "virtual"
		}
	}
	r := chooseRoutes(cands)
	if r.VPN.Iface == "" && vpnAd != "" {
		r.VPN = routeInfo{Iface: vpnAd, Kind: "vpn"}
		why = append(why, "a VPN adapter is up ("+vpnAd+") but carries no default route: a split tunnel")
	}
	if r.Primary.Kind == "virtual" {
		why = append(why, "the only way out found is a virtual adapter ("+r.Primary.Iface+")")
	}

	for i := range ads {
		a := &ads[i]
		switch a.Name {
		case r.Primary.Iface:
			a.Role = "main"
		case r.VPN.Iface:
			a.Role = "tunnel"
		}
		if w := wifi[a.Name]; w != nil {
			a.SSID, a.Signal = w.SSID, w.Signal
		}
	}
	sort.SliceStable(ads, func(i, j int) bool { return rank(ads[i].Role) < rank(ads[j].Role) })
	if r.Primary.Iface != "" {
		why = append(why, fmt.Sprintf("the way out is %s (%s) through %s", r.Primary.Iface, r.Primary.Kind, orNone(r.Primary.IP)))
	} else {
		why = append(why, "no default route on a physical adapter was found")
	}
	return r, ads, why
}

func rank(role string) int {
	switch role {
	case "main":
		return 0
	case "tunnel":
		return 1
	}
	return 2
}

func orNone(s string) string {
	if s == "" {
		return "(no gateway)"
	}
	return s
}

// localAddressesFn is how the machine's addresses are read (tests answer for a machine they are not running on).
var localAddressesFn = localAddresses

// localAddresses maps each IPv4 address of this machine to the name of its adapter.
func localAddresses() map[string]string {
	out := map[string]string{}
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if ip, _, err := net.ParseCIDR(a.String()); err == nil && ip.To4() != nil && !ip.IsLinkLocalUnicast() {
				out[ip.String()] = i.Name
			}
		}
	}
	return out
}

// collectWindowsRaw runs the commands the decision is made from.
func collectWindowsRaw(ctx context.Context, run shellFunc) winRaw {
	ps := func(cmd string) string {
		return run(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", cmd)
	}
	return winRaw{
		Adapters:   ps(winAdapterScript),
		Routes:     ps(winRoutesScript),
		RoutePrint: run(ctx, "route", "print", "-4"),
		Ipconfig:   run(ctx, "ipconfig", "/all"),
		Netsh:      run(ctx, "netsh", "wlan", "show", "interfaces"),
		LocalIPs:   localAddressesFn(),
	}
}

// ifaceAddr is a network interface that is up, with its IPv4 addresses.
type ifaceAddr struct {
	Name string
	IPv4 []string
}

var virtualIface = regexp.MustCompile(`(?i)^(docker\d*|br-.*|veth.*|virbr\d*|vmnet\d*|vboxnet\d*|lo\d*|bridge\d*|awdl\d*|llw\d*|anpi\d*|ap\d*|gif\d*|stf\d*)$`)

// genericAdapters is the adapter list for systems with no richer source (Linux, macOS): every interface that is up and has an address,
// told apart by what its name and the system say, with the way out and the VPN marked from the routes already chosen.
func genericAdapters(ifs []ifaceAddr, main, vpn routeInfo, wireless func(name string) bool) []adapterInfo {
	var out []adapterInfo
	for _, i := range ifs {
		if len(i.IPv4) == 0 {
			continue
		}
		a := adapterInfo{Name: i.Name, IPv4: i.IPv4}
		switch {
		case i.Name == vpn.Iface && vpn.Iface != "", vpnNames.MatchString(i.Name):
			a.Kind = "vpn"
		case virtualIface.MatchString(i.Name):
			a.Kind = "virtual"
		case wireless != nil && wireless(i.Name):
			a.Kind = "wifi"
		case i.Name == main.Iface && main.Kind != "":
			a.Kind = main.Kind
		default:
			a.Kind = "other"
		}
		switch i.Name {
		case main.Iface:
			if main.Iface != "" {
				a.Role, a.Gateway = "main", main.IP
			}
		case vpn.Iface:
			if vpn.Iface != "" {
				a.Role, a.Gateway = "tunnel", vpn.IP
			}
		}
		out = append(out, a)
		if len(out) == 12 {
			break
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return rank(out[i].Role) < rank(out[j].Role) })
	return out
}

// upInterfaces lists the interfaces of this machine that are up, with their IPv4 addresses.
func upInterfaces() []ifaceAddr {
	var out []ifaceAddr
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		a := ifaceAddr{Name: i.Name}
		addrs, _ := i.Addrs()
		for _, ad := range addrs {
			if ip, _, err := net.ParseCIDR(ad.String()); err == nil && ip.To4() != nil && !ip.IsLinkLocalUnicast() {
				a.IPv4 = append(a.IPv4, ip.String())
			}
		}
		out = append(out, a)
	}
	return out
}
