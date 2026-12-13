package main

import (
	"context"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// shellFunc runs a command and returns what it printed (sh is the real one; tests count and answer for it).
type shellFunc func(ctx context.Context, name string, args ...string) string

// winStats is what Windows says about the machine through its own interfaces, without starting a program. Starting powershell.exe costs a
// second or more of processor time (several on a machine busy with antivirus), so doing it for the load, the memory, the uptime and the battery
// every minute would make the agent one of the heaviest things running on a laptop, and its own load reading would measure itself.
// On Windows these are filled in by endpointwin_windows.go; anywhere else they are empty and the PowerShell versions below are used.
type winStats struct {
	// cpu is how busy the processors were since the last call, in percent.
	cpu func() (float64, bool)
	// mem is how much of the physical memory is in use, in percent.
	mem func() (float64, bool)
	// uptime is the seconds since the machine started.
	uptime func() (int64, bool)
	// power is the battery charge in percent (nil when the machine has no battery) and whether it is charging.
	power func() (percent *int, charging *bool, ok bool)
}

// winNative is set at start-up by endpointwin_windows.go.
var winNative winStats

// How long what was learned about the adapters and routes is kept while the machine's network has not changed. Finding them is the
// expensive part (two PowerShell starts and four more programs), and which adapter is the cable, which the Wi-Fi and which the VPN does
// not change from one minute to the next; a change of address, an adapter coming or going, or this time running out asks again.
const winNetworkTTL = 5 * time.Minute

// networkFingerprint changes when an adapter comes, goes, goes up or down, or gets another address: the cheap check that says the
// cached answer about the network may be out of date.
func networkFingerprint() string {
	var parts []string
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		addrs, _ := i.Addrs()
		var as []string
		for _, a := range addrs {
			as = append(as, a.String())
		}
		sort.Strings(as)
		parts = append(parts, i.Name+"|"+strconv.Itoa(int(i.Flags))+"|"+strings.Join(as, ","))
	}
	sort.Strings(parts)
	return strings.Join(parts, ";")
}

// netMemo keeps the last answer about the network.
type netMemo struct {
	mu   sync.Mutex
	at   time.Time
	fp   string
	have bool
	r    routes
	ads  []adapterInfo
	why  []string
}

// get returns the remembered answer while it is fresh and the network is as it was, else asks.
func (m *netMemo) get(now time.Time, fp string, ask func() (routes, []adapterInfo, []string)) (routes, []adapterInfo, []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.have && m.fp == fp && now.Sub(m.at) < winNetworkTTL {
		return m.r, m.ads, m.why
	}
	m.r, m.ads, m.why = ask()
	m.at, m.fp, m.have = now, fp, true
	return m.r, m.ads, m.why
}

// windowsCollectors fills in the collectors for Windows. Everything that can be read from the system directly is, and PowerShell is the
// fallback when a reading is not available (a Windows too old for the call, a restricted machine). The slow questions are asked rarely.
func windowsCollectors(c collectors, run shellFunc, nat winStats) collectors {
	ps := func(ctx context.Context, cmd string) string {
		return run(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", cmd)
	}
	memo := &netMemo{}
	c.network = func(ctx context.Context) (routes, []adapterInfo, []string) {
		return memo.get(time.Now(), networkFingerprint(), func() (routes, []adapterInfo, []string) {
			return decideWindows(collectWindowsRaw(ctx, run))
		})
	}
	c.wifi = func(ctx context.Context, iface string) *wifiInfo {
		return parseNetshWlan(run(ctx, "netsh", "wlan", "show", "interfaces"))
	}
	c.cpu = func(ctx context.Context) *float64 {
		if nat.cpu != nil {
			if f, ok := nat.cpu(); ok {
				return f64Ptr(round1(f))
			}
		}
		if f, err := strconv.ParseFloat(strings.TrimSpace(ps(ctx, "(Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average")), 64); err == nil {
			return f64Ptr(round1(f))
		}
		return nil
	}
	c.mem = func(ctx context.Context) *float64 {
		if nat.mem != nil {
			if f, ok := nat.mem(); ok {
				return f64Ptr(round1(f))
			}
		}
		if f, err := strconv.ParseFloat(strings.TrimSpace(ps(ctx, "$o=Get-CimInstance Win32_OperatingSystem; [math]::Round(100*(1-$o.FreePhysicalMemory/$o.TotalVisibleMemorySize),1)")), 64); err == nil {
			return f64Ptr(f)
		}
		return nil
	}
	c.battery = func(ctx context.Context) (*int, *bool) {
		if nat.power != nil {
			if pct, charging, ok := nat.power(); ok {
				return pct, charging
			}
		}
		if n, err := strconv.Atoi(strings.TrimSpace(ps(ctx, "(Get-CimInstance Win32_Battery | Select-Object -First 1).EstimatedChargeRemaining"))); err == nil {
			return intPtr(n), nil
		}
		return nil, nil
	}
	c.uptime = func() int64 {
		if nat.uptime != nil {
			if n, ok := nat.uptime(); ok {
				return n
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		n, _ := strconv.ParseInt(strings.TrimSpace(ps(ctx, "[int64]((Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime).TotalSeconds")), 10, 64)
		return n
	}
	return c
}
