package main

import (
	"strconv"
	"strings"
	"testing"
)

const netshConnected = `
There is 1 interface on the system:

    Name                   : Wi-Fi
    Description            : Intel(R) Wi-Fi 6 AX201 160MHz
    State                  : connected
    SSID                   : Office
    BSSID                  : aa:bb:cc:dd:ee:ff
    Radio type             : 802.11ax
    Channel                : 36
    Receive rate (Mbps)    : 866.7
    Transmit rate (Mbps)   : 866.7
    Signal                 : 94%
`

// the adapters of a laptop on Wi-Fi with AnyConnect up: the VPN adapter calls itself Ethernet, and Hyper-V has a virtual switch
const anyConnectAdapters = "N|Wi-Fi|Intel(R) Wi-Fi 6 AX201 160MHz|9|Native 802.11|True|192.168.1.23|192.168.1.1\r\n" +
	"N|Ethernet 2|Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64|14|802.3|False|10.8.0.5|10.8.0.1\r\n" +
	"N|vEthernet (Default Switch)|Hyper-V Virtual Ethernet Adapter|14|802.3|False|172.20.0.1|\r\n"

func routeLine(gw, alias, phys, desc string, metric int, hardware, ndis string) string {
	return "R|" + gw + "|" + alias + "|" + phys + "|" + desc + "|" + strconv.Itoa(metric) + "|" + hardware + "|" + ndis + "\r\n"
}

func TestAWifiLaptopUnderAnyConnectIsOnWifiWithATunnel(t *testing.T) {
	raw := winRaw{
		Adapters: anyConnectAdapters,
		Routes: routeLine("10.8.0.1", "Ethernet 2", "802.3", "Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64", 2, "False", "14") +
			routeLine("192.168.1.1", "Wi-Fi", "Native 802.11", "Intel(R) Wi-Fi 6 AX201 160MHz", 55, "True", "9"),
		Netsh: netshConnected,
	}
	r, ads, _ := decideWindows(raw)
	if r.Primary.Iface != "Wi-Fi" || r.Primary.Kind != "wifi" || r.Primary.IP != "192.168.1.1" {
		t.Fatalf("the way out is the Wi-Fi: %+v", r.Primary)
	}
	if r.VPN.Iface != "Ethernet 2" || r.VPN.IP != "10.8.0.1" {
		t.Fatalf("AnyConnect is the tunnel even though it calls itself Ethernet: %+v", r.VPN)
	}
	kinds := map[string]string{}
	roles := map[string]string{}
	for _, a := range ads {
		kinds[a.Name], roles[a.Name] = a.Kind, a.Role
	}
	if kinds["Ethernet 2"] != "vpn" || kinds["vEthernet (Default Switch)"] != "virtual" || kinds["Wi-Fi"] != "wifi" {
		t.Fatalf("%v", kinds)
	}
	if roles["Wi-Fi"] != "main" || roles["Ethernet 2"] != "tunnel" || roles["vEthernet (Default Switch)"] != "" {
		t.Fatalf("%v", roles)
	}
	if ads[0].Name != "Wi-Fi" || ads[1].Name != "Ethernet 2" {
		t.Fatalf("the connection in use, then the tunnel, then the rest: %v", ads)
	}
	if ads[0].SSID != "Office" || ads[0].Signal == nil || *ads[0].Signal != 94 {
		t.Fatalf("the Wi-Fi adapter carries its network and signal: %+v", ads[0])
	}
}

func TestAVirtualAdapterWithTheLowestMetricIsNotTheWayOut(t *testing.T) {
	raw := winRaw{
		Adapters: anyConnectAdapters,
		Routes: routeLine("172.20.0.254", "vEthernet (Default Switch)", "802.3", "Hyper-V Virtual Ethernet Adapter", 5, "False", "14") +
			routeLine("192.168.1.1", "Wi-Fi", "Native 802.11", "Intel(R) Wi-Fi 6 AX201 160MHz", 55, "True", "9"),
		Netsh: netshConnected,
	}
	if r, _, _ := decideWindows(raw); r.Primary.Iface != "Wi-Fi" {
		t.Fatalf("%+v", r.Primary)
	}
}

func TestTheCableBeatsWifiOnlyBecauseItIsReallyTheLowerMetric(t *testing.T) {
	raw := winRaw{
		Adapters: "N|Ethernet|Realtek PCIe GbE Family Controller|14|802.3|True|192.168.1.50|192.168.1.1\r\n" +
			"N|Wi-Fi|Intel(R) Wi-Fi 6 AX201 160MHz|9|Native 802.11|True|192.168.1.23|192.168.1.1\r\n",
		Routes: routeLine("192.168.1.1", "Ethernet", "802.3", "Realtek PCIe GbE Family Controller", 25, "True", "14") +
			routeLine("192.168.1.1", "Wi-Fi", "Native 802.11", "Intel(R) Wi-Fi 6 AX201 160MHz", 55, "True", "9"),
		Netsh: netshConnected,
	}
	r, ads, _ := decideWindows(raw)
	if r.Primary.Iface != "Ethernet" || r.Primary.Kind != "ethernet" {
		t.Fatalf("%+v", r.Primary)
	}
	// and the Wi-Fi it is also connected to is still listed, with its network, not dropped
	var w *adapterInfo
	for i := range ads {
		if ads[i].Name == "Wi-Fi" {
			w = &ads[i]
		}
	}
	if w == nil || w.SSID != "Office" || w.Role != "" {
		t.Fatalf("%+v", ads)
	}
}

const routePrintAnyConnect = `
===========================================================================
Interface List
 12...aa bb cc dd ee ff ......Intel(R) Wi-Fi 6 AX201 160MHz
 15...00 05 9a 3c 7a 00 ......Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64
===========================================================================

IPv4 Route Table
===========================================================================
Active Routes:
Network Destination        Netmask          Gateway       Interface  Metric
          0.0.0.0          0.0.0.0     192.168.1.1   192.168.1.23     45
          0.0.0.0          0.0.0.0        10.8.0.1       10.8.0.5      2
         10.8.0.0    255.255.255.0         On-link       10.8.0.5    257
===========================================================================
`

const ipconfigAnyConnect = `
Windows IP Configuration

Wireless LAN adapter Wi-Fi:

   Connection-specific DNS Suffix  . : corp.example
   Description . . . . . . . . . . . : Intel(R) Wi-Fi 6 AX201 160MHz
   IPv4 Address. . . . . . . . . . . : 192.168.1.23(Preferred)

Ethernet adapter Ethernet 2:

   Description . . . . . . . . . . . : Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64
   IPv4 Address. . . . . . . . . . . : 10.8.0.5(Preferred)
`

func TestWithPowerShellBlockedItStillFindsTheWifiAndTheVPN(t *testing.T) {
	raw := winRaw{
		RoutePrint: routePrintAnyConnect,
		Ipconfig:   ipconfigAnyConnect,
		Netsh:      netshConnected,
		LocalIPs:   map[string]string{"192.168.1.23": "Wi-Fi", "10.8.0.5": "Ethernet 2"},
	}
	r, ads, why := decideWindows(raw)
	if r.Primary.Iface != "Wi-Fi" || r.Primary.Kind != "wifi" || r.Primary.IP != "192.168.1.1" {
		t.Fatalf("not Ethernet: %+v", r.Primary)
	}
	if r.VPN.Iface != "Ethernet 2" || r.VPN.IP != "10.8.0.1" {
		t.Fatalf("%+v", r.VPN)
	}
	if len(ads) != 2 || ads[0].Name != "Wi-Fi" || ads[0].SSID != "Office" || ads[1].Kind != "vpn" {
		t.Fatalf("%+v", ads)
	}
	if !strings.Contains(strings.Join(why, "\n"), "PowerShell gave no adapters") {
		t.Fatalf("it says why it used the other way: %v", why)
	}
}

func TestAConnectionTypeIsNeverGuessedFromAName(t *testing.T) {
	// nothing says "Ethernet" is a cable (no PowerShell, no ipconfig descriptions, no Wi-Fi): it is "other", not ethernet
	raw := winRaw{
		RoutePrint: "          0.0.0.0          0.0.0.0     192.168.1.1   192.168.1.50     25\n",
		LocalIPs:   map[string]string{"192.168.1.50": "Ethernet"},
	}
	r, _, _ := decideWindows(raw)
	if r.Primary.Iface != "Ethernet" || r.Primary.Kind != "other" {
		t.Fatalf("%+v", r.Primary)
	}
}

func TestClassifyingWindowsAdapters(t *testing.T) {
	for _, c := range []struct{ name, desc, ndis, phys, hw, want string }{
		{"Wi-Fi", "Intel(R) Wi-Fi 6 AX201", "9", "Native 802.11", "True", "wifi"},
		{"Ethernet", "Realtek PCIe GbE", "14", "802.3", "True", "ethernet"},
		{"Ethernet 2", "Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter", "14", "802.3", "False", "vpn"},
		{"Local Area Connection", "Juniper Network Connect Virtual Adapter", "0", "Unspecified", "False", "vpn"},
		{"vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter", "14", "802.3", "False", "virtual"},
		{"Cellular", "Sierra Wireless EM7565", "8", "Wireless WAN", "True", "cellular"},
		{"Mystery", "Some Adapter", "0", "Unspecified", "True", "other"},
		{"WLAN", "", "", "", "", "wifi"}, // with no number and no text from the driver the name is the last evidence
	} {
		if got := classifyWindowsAdapter(c.name, c.desc, c.ndis, c.phys, c.hw); got != c.want {
			t.Errorf("%s: got %s want %s", c.name, got, c.want)
		}
	}
}

func TestParseRoutePrintFindsDefaultAndSplitDefaultRoutes(t *testing.T) {
	rows := parseRoutePrint(routePrintAnyConnect + "          0.0.0.0        128.0.0.0     10.8.0.1       10.8.0.5      3\n       128.0.0.0        128.0.0.0     10.8.0.1       10.8.0.5      3\n")
	if len(rows) != 4 {
		t.Fatalf("%+v", rows)
	}
	if rows[0].Gateway != "192.168.1.1" || rows[0].InterfaceIP != "192.168.1.23" || rows[0].Metric != 45 || rows[0].Split {
		t.Fatalf("%+v", rows[0])
	}
	if !rows[2].Split || !rows[3].Split {
		t.Fatalf("%+v", rows)
	}
}

func TestTheDiagnosticReportShowsTheDecisionAndItsInput(t *testing.T) {
	raw := winRaw{
		Adapters: anyConnectAdapters,
		Routes: routeLine("10.8.0.1", "Ethernet 2", "802.3", "Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64", 2, "False", "14") +
			routeLine("192.168.1.1", "Wi-Fi", "Native 802.11", "Intel(R) Wi-Fi 6 AX201 160MHz", 55, "True", "9"),
		Netsh: netshConnected + strings.Repeat("x", 9000),
	}
	r, ads, why := decideWindows(raw)
	s := EndpointSample{Net: epNet{Iface: r.Primary.Iface, Type: r.Primary.Kind}, Gateway: &gwInfo{IP: r.Primary.IP, Probe: "icmp"}, VPN: true, VPNIface: r.VPN.Iface, Adapters: ads}
	out := diagnoseReport(s, &hardwareInfo{Model: "Latitude 7440"}, &raw, why)
	for _, want := range []string{
		"Connection: wifi (Wi-Fi)", "Gateway: 192.168.1.1 (icmp)", "VPN: Ethernet 2", "<- in use", "<- VPN tunnel",
		"Latitude 7440", "--- route print -4 ---", "--- netsh wlan show interfaces ---", "the way out is Wi-Fi",
		"(nothing: the command is blocked or printed nothing)", // route print was not collected in this fixture
		"... (cut)",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("the report lacks %q:\n%s", want, out)
		}
	}
	// a machine that tells nothing still gets a report that says so
	empty := diagnoseReport(EndpointSample{}, nil, nil, nil)
	if !strings.Contains(empty, "Connection: -") || !strings.Contains(empty, "(none reported)") || !strings.Contains(empty, "not available") {
		t.Fatal(empty)
	}
}

func TestGenericAdaptersTellTheWayOutTheVPNAndSoftwareAdaptersApart(t *testing.T) {
	ifs := []ifaceAddr{
		{"docker0", []string{"172.17.0.1"}},
		{"tun0", []string{"10.8.0.5"}},
		{"wlan0", []string{"192.168.1.23"}},
		{"eth1", []string{"192.168.1.50"}},
		{"eth2", nil}, // up with no address: not listed
	}
	main := routeInfo{IP: "192.168.1.1", Iface: "wlan0", Kind: "wifi"}
	vpn := routeInfo{IP: "10.8.0.1", Iface: "tun0", Kind: "vpn"}
	ads := genericAdapters(ifs, main, vpn, func(n string) bool { return n == "wlan0" })
	if len(ads) != 4 {
		t.Fatalf("%+v", ads)
	}
	if ads[0].Name != "wlan0" || ads[0].Role != "main" || ads[0].Kind != "wifi" || ads[0].Gateway != "192.168.1.1" {
		t.Fatalf("%+v", ads[0])
	}
	if ads[1].Name != "tun0" || ads[1].Role != "tunnel" || ads[1].Kind != "vpn" {
		t.Fatalf("%+v", ads[1])
	}
	byName := map[string]adapterInfo{}
	for _, a := range ads {
		byName[a.Name] = a
	}
	if byName["docker0"].Kind != "virtual" || byName["eth1"].Kind != "other" || byName["eth1"].Role != "" {
		t.Fatalf("a software adapter is virtual; an interface nothing describes is not called ethernet: %+v", byName)
	}
	// no more than twelve
	var many []ifaceAddr
	for i := 0; i < 30; i++ {
		many = append(many, ifaceAddr{Name: "x" + strconv.Itoa(i), IPv4: []string{"10.0.0.1"}})
	}
	if got := genericAdapters(many, routeInfo{}, routeInfo{}, nil); len(got) != 12 {
		t.Fatal(len(got))
	}
}
