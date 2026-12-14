package main

import (
	"context"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// darwinCollectors fills in the collectors for macOS from the programs it ships. run starts a program and exists says whether a file is there,
// so the whole thing can be exercised with the output of a real Mac on any machine.
func darwinCollectors(c collectors, run shellFunc, exists func(string) bool) collectors {
	// The names of the hardware ports ("Wi-Fi", "Thunderbolt Ethernet") change when hardware is added, not minute to minute: asking
	// networksetup once in a while is enough.
	var portsMu sync.Mutex
	var portsAt time.Time
	var ports map[string]string
	hardwarePorts := func(ctx context.Context) map[string]string {
		portsMu.Lock()
		defer portsMu.Unlock()
		if ports == nil || time.Since(portsAt) > 10*time.Minute {
			ports, portsAt = parseHardwarePorts(run(ctx, "networksetup", "-listallhardwareports")), time.Now()
		}
		return ports
	}
	c.route = func(ctx context.Context) routes {
		r := chooseRoutes(parseNetstatRoutes(run(ctx, "netstat", "-rn", "-f", "inet")))
		if r.Primary.Iface == "" { // netstat gave nothing usable: the single best route is better than none
			if gw, ifc := parseDarwinRoute(run(ctx, "route", "-n", "get", "default")); ifc != "" && !isVPNAdapter(ifc, "") {
				r.Primary = routeInfo{IP: gw, Iface: ifc}
			}
		}
		if r.Primary.Iface != "" {
			r.Primary.Kind = "ethernet"
			if port, ok := hardwarePorts(ctx)[r.Primary.Iface]; ok {
				r.Primary.Kind = kindOfPort(port)
			}
		}
		return r
	}
	c.wifi = func(ctx context.Context, iface string) *wifiInfo {
		const airport = "/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport"
		if exists(airport) { // macOS 14.4 and later no longer have it
			if w := parseAirportI(run(ctx, airport, "-I")); w != nil {
				return w
			}
		}
		if w := parseSystemProfilerWifi([]byte(run(ctx, "system_profiler", "SPAirPortDataType", "-json")), iface); w != nil {
			return w
		}
		if o := strings.TrimSpace(run(ctx, "networksetup", "-getairportnetwork", iface)); strings.Contains(o, ": ") { // the name is all that is left without extra permissions
			return &wifiInfo{SSID: strings.TrimSpace(o[strings.LastIndex(o, ": ")+2:])}
		}
		return nil
	}
	c.cpu = func(ctx context.Context) *float64 {
		return parseTopCPU(run(ctx, "top", "-l", "2", "-s", "1", "-n", "0"))
	}
	c.mem = func(ctx context.Context) *float64 {
		total, _ := strconv.ParseFloat(strings.TrimSpace(run(ctx, "sysctl", "-n", "hw.memsize")), 64)
		return parseVMStat(run(ctx, "vm_stat"), total)
	}
	c.battery = func(ctx context.Context) (*int, *bool) { return parsePmset(run(ctx, "pmset", "-g", "batt")) }
	c.uptime = func() int64 {
		if m := regexp.MustCompile(`sec = (\d+)`).FindStringSubmatch(run(context.Background(), "sysctl", "-n", "kern.boottime")); m != nil {
			n, _ := strconv.ParseInt(m[1], 10, 64)
			return time.Now().Unix() - n
		}
		return 0
	}
	return c
}
