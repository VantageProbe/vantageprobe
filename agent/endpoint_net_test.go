package main

import (
	"context"
	"net"
	"os"
	"strings"
	"testing"
	"time"
)

func TestWindowsRoutesSeparateTheCableFromTheVPNOnTop(t *testing.T) {
	out := "A|Ethernet|802.3|Intel(R) Ethernet Connection\r\nA|Wi-Fi|Native 802.11|Intel(R) Wi-Fi 6 AX201\r\nA|Cisco AnyConnect|Unspecified|Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter\r\n" +
		"R|10.99.0.1|Cisco AnyConnect|Unspecified|Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter|1\r\n" +
		"R|192.168.1.1|Ethernet|802.3|Intel(R) Ethernet Connection|25\r\nR|192.168.1.1|Wi-Fi|Native 802.11|Intel(R) Wi-Fi 6 AX201|55\r\n"
	cands, vpnAd := parseWinRoutes(out)
	r := chooseRoutes(cands)
	if r.Primary.Iface != "Ethernet" || r.Primary.Kind != "ethernet" || r.Primary.IP != "192.168.1.1" {
		t.Fatalf("the cable is the way out under the VPN: %+v", r)
	}
	if r.VPN.Iface != "Cisco AnyConnect" || r.VPN.IP != "10.99.0.1" || vpnAd != "Cisco AnyConnect" {
		t.Fatalf("%+v %q", r.VPN, vpnAd)
	}
	// Cable out: Wi-Fi is the way out, still under the VPN.
	out2 := "A|Wi-Fi|Native 802.11|Intel(R) Wi-Fi 6 AX201\nA|Cisco AnyConnect|Unspecified|Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter\n" +
		"R|10.99.0.1|Cisco AnyConnect|Unspecified|Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter|1\nR|192.168.1.1|Wi-Fi|Native 802.11|Intel(R) Wi-Fi 6 AX201|55\n"
	c2, _ := parseWinRoutes(out2)
	if r := chooseRoutes(c2); r.Primary.Kind != "wifi" || r.Primary.Iface != "Wi-Fi" {
		t.Fatalf("%+v", r)
	}
	// A split-tunnel VPN has no default route of its own: it is still found as an adapter that is
	// up.
	c3, ad3 := parseWinRoutes("A|Ethernet|802.3|Realtek\nA|WireGuard Tunnel|Unspecified|WireGuard Tunnel\nR|10.0.0.1|Ethernet|802.3|Realtek|25\n")
	if r := chooseRoutes(c3); r.Primary.Kind != "ethernet" || r.VPN.Iface != "" || ad3 != "WireGuard Tunnel" {
		t.Fatalf("%+v %q", r, ad3)
	}
	// Nothing up: no routes at all.
	if c, ad := parseWinRoutes("\r\n"); len(c) != 0 || ad != "" {
		t.Fatal("no adapters, no routes")
	}
	// A Hyper-V or Docker adapter is not a VPN.
	if isVPNAdapter("vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter") {
		t.Fatal("virtual machine switches are not VPNs")
	}
}

func TestLinuxRoutesSeeThroughSplitTunnelVPN(t *testing.T) {
	route := "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n" +
		"tun0\t00000000\t0100000A\t0003\t0\t0\t0\t00000080\t0\t0\t0\n" +
		"tun0\t00000080\t0100000A\t0003\t0\t0\t0\t00000080\t0\t0\t0\n" +
		"wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n" +
		"wlan0\t0001A8C0\t00000000\t0001\t0\t0\t600\t00FFFFFF\t0\t0\t0\n"
	r := chooseRoutes(parseProcNetRoutes(route, func(i string) bool { return strings.HasPrefix(i, "tun") }))
	if r.Primary.Iface != "wlan0" || r.Primary.IP != "192.168.1.1" || r.VPN.Iface != "tun0" || r.VPN.IP != "10.0.0.1" {
		t.Fatalf("%+v", r)
	}
	// No VPN: just the route, and a route without a gateway is not a way out.
	r = chooseRoutes(parseProcNetRoutes("Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\neth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n", func(string) bool { return false }))
	if r.Primary.Iface != "eth0" || r.VPN.Iface != "" {
		t.Fatalf("%+v", r)
	}
	if r := chooseRoutes(parseProcNetRoutes("Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nlo\t00000000\t00000000\t0001\t0\t0\t0\t00000000\n", func(string) bool { return false })); r.Primary.Iface != "" {
		t.Fatalf("%+v", r)
	}
}

func TestMacRoutesIgnoreSystemTunnelsAndFindARealVPN(t *testing.T) {
	plain := "Routing tables\n\nInternet:\nDestination        Gateway            Flags               Netif Expire\ndefault            192.168.1.1        UGScg                 en0\ndefault            link#17            UCSIg               utun3\n127                127.0.0.1          UCS                   lo0\n"
	r := chooseRoutes(parseNetstatRoutes(plain))
	if r.Primary.Iface != "en0" || r.Primary.IP != "192.168.1.1" || r.VPN.IP != "" {
		t.Fatalf("%+v", r)
	}
	vpn := "default            192.168.1.1        UGScg                 en0\n0/1                10.8.0.5           UGSc                utun4\n128.0/1            10.8.0.5           UGSc                utun4\n"
	r = chooseRoutes(parseNetstatRoutes(vpn))
	if r.Primary.Iface != "en0" || r.VPN.Iface != "utun4" || r.VPN.IP != "10.8.0.5" {
		t.Fatalf("%+v", r)
	}
}

func TestMacHardwarePortsTellEthernetFromWifi(t *testing.T) {
	ports := parseHardwarePorts("Hardware Port: Wi-Fi\nDevice: en0\nEthernet Address: aa\n\nHardware Port: USB 10/100/1000 LAN\nDevice: en5\nEthernet Address: bb\n\nHardware Port: iPhone USB\nDevice: en7\n\nHardware Port: Thunderbolt Bridge\nDevice: bridge0\n")
	want := map[string]string{"en0": "wifi", "en5": "ethernet", "en7": "cellular", "bridge0": "other"}
	for dev, kind := range want {
		if got := kindOfPort(ports[dev]); got != kind {
			t.Fatalf("%s: %q -> %s, want %s", dev, ports[dev], got, kind)
		}
	}
}

func TestMacSystemProfilerWifiWhenAirportIsGone(t *testing.T) {
	js := `{"SPAirPortDataType":[{"spairport_airport_interfaces":[{"_name":"awdl0"},{"_name":"en0","spairport_current_network_information":{"_name":"Office","spairport_network_channel":"149 (5GHz, 80MHz)","spairport_network_phymode":"802.11ax","spairport_network_rate":1200,"spairport_signal_noise":"-58 dBm / -93 dBm"}}]}]}`
	w := parseSystemProfilerWifi([]byte(js), "en0")
	if w == nil || w.SSID != "Office" || *w.RSSI != -58 || *w.Signal != 84 || w.Channel != 149 || w.Band != "5 GHz" || w.LinkMbp != 1200 {
		t.Fatalf("%+v", w)
	}
	hidden := `{"SPAirPortDataType":[{"spairport_airport_interfaces":[{"_name":"en0","spairport_current_network_information":{"_name":"<redacted>","spairport_signal_noise":"-70 dBm / -90 dBm","spairport_network_channel":"6 (2GHz, 20MHz)"}}]}]}`
	if w := parseSystemProfilerWifi([]byte(hidden), "en0"); w == nil || w.SSID != "" || *w.RSSI != -70 || w.Band != "2.4 GHz" {
		t.Fatalf("the signal is still useful when the name is hidden: %+v", w)
	}
	if parseSystemProfilerWifi([]byte(`{"SPAirPortDataType":[{"spairport_airport_interfaces":[{"_name":"en0"}]}]}`), "en0") != nil || parseSystemProfilerWifi([]byte("nope"), "en0") != nil {
		t.Fatal("not connected must be nil")
	}
}

func sampleWith(route routeInfo, wifi *wifiInfo) EndpointSample {
	return sampleWithVPN(route, routeInfo{}, wifi)
}

func sampleWithVPN(route, vpn routeInfo, wifi *wifiInfo) EndpointSample {
	c := collectors{
		ifaces: func() []string { return []string{"eth0"} },
		route:  func(ctx context.Context) routes { return routes{Primary: route, VPN: vpn} },
		wifi: func(ctx context.Context, iface string) *wifiInfo {
			return wifi
		},
		ping: func(ctx context.Context, host string) (*float64, *float64) { v, l := 1.5, 0.0; return &v, &l },
	}
	return c.sample(context.Background(), "")
}

func TestUnpluggedEthernetIsNotReportedAsEthernetOrWifi(t *testing.T) {
	cardOn := &wifiInfo{SSID: "Cafe", RSSI: intPtr(-60)}
	// Cable in, Wi-Fi card also associated: the traffic leaves by the cable, so no Wi-Fi details
	// belong to it.
	if s := sampleWith(routeInfo{IP: "10.0.0.1", Iface: "Ethernet", Kind: "ethernet"}, cardOn); s.Net.Type != "ethernet" || s.Wifi != nil {
		t.Fatalf("%+v %+v", s.Net, s.Wifi)
	}
	// Cable out: the default route now goes through Wi-Fi and its signal is reported.
	if s := sampleWith(routeInfo{IP: "192.168.1.1", Iface: "Wi-Fi", Kind: "wifi"}, cardOn); s.Net.Type != "wifi" || s.Wifi == nil || *s.Wifi.RSSI != -60 || s.Gateway == nil || s.Gateway.IP != "192.168.1.1" {
		t.Fatalf("%+v %+v %+v", s.Net, s.Wifi, s.Gateway)
	}
	// No route at all: the sample says so rather than naming whatever interface sorts first.
	if s := sampleWith(routeInfo{}, cardOn); s.Net.Type != "none" || s.Gateway != nil || s.Wifi != nil {
		t.Fatalf("%+v", s)
	}
}

func TestGatewayThatIgnoresPingIsStillMeasured(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	defer ln.Close()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	_ = port
	loss100 := 100.0
	c := collectors{ping: func(ctx context.Context, host string) (*float64, *float64) { return nil, &loss100 }}
	// Nothing listens on 53, 80 or 443 on 127.0.0.1 here, so every connect is refused quickly: that
	// proves the host is up.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	rtt, loss, probe := c.probeGateway(ctx, "127.0.0.1")
	if probe != "tcp" || rtt == nil || loss == nil || *loss != 0 {
		t.Fatalf("rtt=%v loss=%v probe=%s", rtt, loss, probe)
	}
	// ICMP that works is used as is.
	ok := 2.0
	zero := 0.0
	c = collectors{ping: func(ctx context.Context, host string) (*float64, *float64) { return &ok, &zero }}
	if r, _, p := c.probeGateway(ctx, "127.0.0.1"); p != "icmp" || *r != 2 {
		t.Fatalf("%v %s", r, p)
	}
}

func TestEndpointSubcommandFlags(t *testing.T) {
	t.Setenv("CONTROL_URL", "")
	t.Setenv("ENROLL_TOKEN", "")
	t.Setenv("AUTO_UPDATE", "")
	if err := applyEndpointArgs([]string{"--control-url", "https://vantageprobe.example.com", "--enroll-token", "enr_x", "--no-auto-update", "--interval", "30"}); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("CONTROL_URL") != "https://vantageprobe.example.com" || os.Getenv("ENROLL_TOKEN") != "enr_x" || os.Getenv("AUTO_UPDATE") != "false" || os.Getenv("ENDPOINT_INTERVAL_SECONDS") != "30" {
		t.Fatal("flags must land in the environment the endpoint mode reads")
	}
	// a device that is already enrolled needs only the address
	t.Setenv("CONTROL_URL", "")
	t.Setenv("ENROLL_TOKEN", "")
	if err := applyEndpointArgs([]string{"--control-url", "http://10.0.0.5:8080"}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CONTROL_URL", "")
	if err := applyEndpointArgs(nil); err == nil || !strings.Contains(err.Error(), "--control-url") {
		t.Fatalf("a missing address must be explained: %v", err)
	}
	if err := applyEndpointArgs([]string{"stray"}); err == nil {
		t.Fatal("stray arguments are refused")
	}
}

func TestVPNIsReportedNextToTheRealConnection(t *testing.T) {
	cable := routeInfo{IP: "192.168.1.1", Iface: "Ethernet", Kind: "ethernet"}
	s := sampleWithVPN(cable, routeInfo{IP: "10.99.0.1", Iface: "Cisco AnyConnect", Kind: "vpn"}, nil)
	if s.Net.Type != "ethernet" || s.Gateway == nil || s.Gateway.IP != "192.168.1.1" || s.Gateway.RTTMs == nil {
		t.Fatalf("the connection is the cable and its own gateway is timed: %+v %+v", s.Net, s.Gateway)
	}
	if !s.VPN || s.VPNIface != "Cisco AnyConnect" || s.VPNGateway == nil || s.VPNGateway.IP != "10.99.0.1" || s.VPNGateway.RTTMs == nil {
		t.Fatalf("the VPN gateway has its own latency: %+v", s.VPNGateway)
	}
	// A system interface named like a tunnel is not a VPN when the routes say none carries traffic.
	c := collectors{ifaces: func() []string { return []string{"utun0", "en0"} }, route: func(ctx context.Context) routes { return routes{Primary: cable} }}
	if s := c.sample(context.Background(), ""); s.VPN || s.VPNIface != "" {
		t.Fatalf("%+v", s)
	}
}

func TestTheKernelsWirelessFileGivesTheSignalWhenNoToolIsInstalled(t *testing.T) {
	const proc = `Inter-| sta-|   Quality        |   Discarded packets               | Missed | WE
 face | tus | link level noise |  nwid  crypt   frag  retry   misc | beacon | 22
wlp3s0: 0000   58.  -52.  -256        0      0      0      6      0        0
`
	w := parseProcNetWireless(proc, "wlp3s0")
	if w == nil || w.RSSI == nil || *w.RSSI != -52 || w.Signal == nil || *w.Signal != 96 || w.SSID != "" {
		t.Fatalf("a signal in dBm is read as one: %+v", w)
	}
	// a driver that reports its level in 0-255 units: only the quality can be used
	const units = ` face | tus | link level noise |  nwid  crypt   frag  retry   misc | beacon | 22
wlan0: 0000   35.  180.  -256        0      0      0      0      0        0
`
	if w := parseProcNetWireless(units, "wlan0"); w == nil || w.RSSI != nil || w.Signal == nil || *w.Signal != 50 {
		t.Fatalf("units that are not dBm are not made into dBm: %+v", w)
	}
	if parseProcNetWireless(proc, "eth0") != nil || parseProcNetWireless("", "wlan0") != nil || parseProcNetWireless("garbage", "wlan0") != nil {
		t.Fatal("an interface that is not listed has no reading")
	}
}
