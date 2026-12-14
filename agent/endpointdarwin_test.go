package main

import (
	"context"
	"sync"
	"testing"
)

// A fake Mac. Everything it prints is what macOS 14.4 and later prints: no airport tool, system_profiler for the Wi-Fi, two samples from top.
type fakeMac struct {
	mu      sync.Mutex
	started map[string]int
	vpn     bool
	airport bool
}

const macNetstat = `Routing tables

Internet:
Destination        Gateway            Flags               Netif Expire
default            192.168.1.1        UGScg                 en0
default            link#18            UCSIg           bridge100      !
127                127.0.0.1          UCS                   lo0
127.0.0.1          127.0.0.1          UH                    lo0
169.254            link#14            UCS                   en0      !
192.168.1          link#14            UCS                   en0      !
192.168.1.1/32     link#14            UCS                   en0      !
192.168.1.23/32    link#14            UCS                   en0      !
224.0.0/4          link#14            UmCS                  en0      !
`

const macNetstatVPN = macNetstat + `0/1                10.8.0.1           UGSc                utun4
128.0/1            10.8.0.1           UGSc                utun4
10.8.0.1           10.8.0.5           UH                  utun4
`

const macPorts = `
Hardware Port: Ethernet Adapter (en4)
Device: en4
Ethernet Address: aa:bb:cc:00:00:01

Hardware Port: Wi-Fi
Device: en0
Ethernet Address: aa:bb:cc:00:00:02

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: N/A
`

const macProfiler = `{"SPAirPortDataType":[{"spairport_airport_interfaces":[{"_name":"awdl0"},{"_name":"en0","spairport_current_network_information":{"_name":"Office","spairport_network_channel":"149 (5GHz, 80MHz)","spairport_network_phymode":"802.11ax","spairport_network_rate":1200,"spairport_signal_noise":"-58 dBm / -93 dBm"}}]}]}`

const macTop = "Processes: 392 total, 3 running, 389 sleeping, 2112 threads\n2026/11/28 00:29:43\nLoad Avg: 2.35, 2.07, 1.98\nCPU usage: 100.0% user, 0.0% sys, 0.0% idle\nSharedLibs: 1M resident\n\nProcesses: 392 total, 2 running, 390 sleeping\n2026/11/28 00:29:44\nLoad Avg: 2.35, 2.07, 1.98\nCPU usage: 4.10% user, 6.20% sys, 89.70% idle\nSharedLibs: 1M resident\n"

const macVMStat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               20000.
Pages active:                            400000.
Pages inactive:                          380000.
Pages speculative:                         5000.
`

func (f *fakeMac) run(ctx context.Context, name string, args ...string) string {
	f.mu.Lock()
	if f.started == nil {
		f.started = map[string]int{}
	}
	key := name
	if name == "system_profiler" || name == "networksetup" || name == "sysctl" {
		key += " " + args[0]
	}
	f.started[key]++
	f.mu.Unlock()
	switch name {
	case "netstat":
		if f.vpn {
			return macNetstatVPN
		}
		return macNetstat
	case "networksetup":
		if args[0] == "-listallhardwareports" {
			return macPorts
		}
	case "system_profiler":
		return macProfiler
	case "top":
		return macTop
	case "vm_stat":
		return macVMStat
	case "sysctl":
		if args[len(args)-1] == "hw.memsize" {
			return "17179869184\n"
		}
		if args[len(args)-1] == "kern.boottime" {
			return "{ sec = 1764288000, usec = 0 } Sat Nov 28 00:00:00 2026\n"
		}
	case "pmset":
		return "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t87%; discharging; 5:12 remaining present: true\n"
	}
	return ""
}

func (f *fakeMac) count(k string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.started[k]
}

func macCollectors(f *fakeMac) collectors {
	base := collectors{
		ifaces: func() []string { return []string{"en0"} },
		dns:    func(context.Context, string) (*float64, string) { return f64Ptr(15), "" },
		ping:   func(context.Context, string) (*float64, *float64) { return f64Ptr(4), f64Ptr(0) }, // never the real network
	}
	return darwinCollectors(base, f.run, func(string) bool { return f.airport })
}

func TestAMacOnWifiIsReadFromWhatMacOSPrints(t *testing.T) {
	f := &fakeMac{}
	s := macCollectors(f).sample(context.Background(), "example.com")
	if s.Net.Type != "wifi" || s.Net.Iface != "en0" || s.Gateway == nil || s.Gateway.IP != "192.168.1.1" {
		t.Fatalf("the way out is the Wi-Fi on en0: %+v %+v", s.Net, s.Gateway)
	}
	if s.Wifi == nil || s.Wifi.SSID != "Office" || s.Wifi.Channel != 149 || s.Wifi.Band != "5 GHz" || s.Wifi.RSSI == nil || *s.Wifi.RSSI != -58 {
		t.Fatalf("the Wi-Fi link comes from system_profiler, since macOS 14.4 has no airport: %+v", s.Wifi)
	}
	if s.VPN {
		t.Fatalf("no VPN here: %+v", s)
	}
	if s.CPUPct == nil || *s.CPUPct != 10.3 {
		t.Fatalf("the load is the second sample of top, not the first (which says 100%%): %v", s.CPUPct)
	}
	if s.MemPct == nil || s.Battery == nil || *s.Battery != 87 || s.Charging == nil || *s.Charging || s.UptimeS <= 0 {
		t.Fatalf("memory, battery (discharging) and uptime: %+v", s)
	}
	if f.count("airport") != 0 {
		t.Fatal("the airport tool is not there to run")
	}
}

func TestAMacUnderAnyConnectShowsTheTunnelBesideTheRealConnection(t *testing.T) {
	f := &fakeMac{vpn: true}
	s := macCollectors(f).sample(context.Background(), "example.com")
	if s.Net.Type != "wifi" || s.Net.Iface != "en0" {
		t.Fatalf("the real connection is still the Wi-Fi: %+v", s.Net)
	}
	if !s.VPN || s.VPNGateway == nil || s.VPNGateway.IP != "10.8.0.1" {
		t.Fatalf("the tunnel and its gateway are reported on their own: %+v %+v", s.VPN, s.VPNGateway)
	}
}

func TestAMacDoesNotAskForTheHardwarePortsEveryMinute(t *testing.T) {
	f := &fakeMac{}
	col := macCollectors(f)
	for i := 0; i < 5; i++ {
		col.sample(context.Background(), "example.com")
	}
	if n := f.count("networksetup -listallhardwareports"); n != 1 {
		t.Fatalf("the port names are asked about once, not %d times", n)
	}
	for _, once := range []string{"top", "vm_stat", "pmset", "netstat"} {
		if n := f.count(once); n != 5 {
			t.Fatalf("%s runs once per sample (5), ran %d times", once, n)
		}
	}
}

func TestAMacWithAnAirportToolUsesItFirst(t *testing.T) {
	f := &fakeMac{airport: true}
	macCollectors(f).sample(context.Background(), "example.com")
	if f.count("/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport") != 1 {
		t.Fatalf("an older macOS still has airport: %v", f.started)
	}
}
