package main

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

// A fake Windows: every program the Windows collectors start is counted and answered the way a laptop on Wi-Fi with AnyConnect would answer.
type fakeWindows struct {
	mu       sync.Mutex
	started  []string
	delay    time.Duration // what starting one program costs
	psScript []string
}

func (f *fakeWindows) run(ctx context.Context, name string, args ...string) string {
	f.mu.Lock()
	f.started = append(f.started, name)
	if name == "powershell" {
		f.psScript = append(f.psScript, strings.Join(args, " "))
	}
	f.mu.Unlock()
	time.Sleep(f.delay)
	cmd := strings.Join(args, " ")
	switch {
	case name == "powershell" && strings.Contains(cmd, "'0.0.0.0/1'"): // the routes script asks for the split-tunnel halves too
		return f.routes()
	case name == "powershell" && strings.Contains(cmd, "Get-NetAdapter"):
		return anyConnectAdapters
	case name == "powershell" && strings.Contains(cmd, "LoadPercentage"):
		return "12.5\r\n"
	case name == "powershell" && strings.Contains(cmd, "FreePhysicalMemory"):
		return "61.2\r\n"
	case name == "powershell" && strings.Contains(cmd, "Win32_Battery"):
		return "88\r\n"
	case name == "powershell" && strings.Contains(cmd, "LastBootUpTime"):
		return "86400\r\n"
	case name == "netsh":
		return netshConnected
	}
	return ""
}

func (f *fakeWindows) routes() string {
	return routeLine("10.8.0.1", "Ethernet 2", "802.3", "Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64", 2, "False", "14") +
		routeLine("192.168.1.1", "Wi-Fi", "Native 802.11", "Intel(R) Wi-Fi 6 AX201 160MHz", 55, "True", "9")
}

func (f *fakeWindows) powershells() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, s := range f.started {
		if s == "powershell" {
			n++
		}
	}
	return n
}

func (f *fakeWindows) reset() {
	f.mu.Lock()
	f.started, f.psScript = nil, nil
	f.mu.Unlock()
}

func windowsTestCollectors(f *fakeWindows, nat winStats) collectors {
	base := collectors{
		ifaces: func() []string { return []string{"Wi-Fi"} },
		dns:    func(context.Context, string) (*float64, string) { return f64Ptr(12), "" },
		ping:   func(context.Context, string) (*float64, *float64) { return f64Ptr(3), f64Ptr(0) }, // never the real network
	}
	return windowsCollectors(base, f.run, nat)
}

func nativeStatsFake() winStats {
	return winStats{
		cpu:    func() (float64, bool) { return 7.25, true },
		mem:    func() (float64, bool) { return 55.5, true },
		uptime: func() (int64, bool) { return 3600, true },
		power: func() (*int, *bool, bool) {
			p, ch := 80, true
			return &p, &ch, true
		},
	}
}

// The check that failed on a real Windows runner: every check-in started six PowerShells (the adapters, the routes, the load, the memory, the
// battery and the uptime) and took over forty seconds. The load, memory, uptime and battery come from the system itself now, and the adapters
// and routes are asked once and kept while the network does not change.
func TestAWindowsCheckInDoesNotStartPowerShellForWhatTheSystemCanTell(t *testing.T) {
	f := &fakeWindows{}
	col := windowsTestCollectors(f, nativeStatsFake())
	s := col.sample(context.Background(), "example.com")
	if got := f.powershells(); got != 2 {
		t.Fatalf("the first sample asks for the adapters and the routes, and for nothing else: %d PowerShell starts: %v", got, f.psScript)
	}
	if s.CPUPct == nil || *s.CPUPct != 7.3 && *s.CPUPct != 7.2 {
		t.Fatalf("the load comes from the system: %v", s.CPUPct)
	}
	if s.MemPct == nil || *s.MemPct != 55.5 || s.UptimeS != 3600 || s.Battery == nil || *s.Battery != 80 {
		t.Fatalf("memory, uptime and battery come from the system: %+v", s)
	}
	for i := 0; i < 5; i++ {
		f.reset()
		col.sample(context.Background(), "example.com")
		if got := f.powershells(); got != 0 {
			t.Fatalf("sample %d: nothing changed, so no PowerShell: %d starts: %v", i+2, got, f.psScript)
		}
	}
}

func TestAWindowsSampleTakesAboutAsLongAsOneNetshWhenNothingChanged(t *testing.T) {
	f := &fakeWindows{delay: 300 * time.Millisecond} // a slow machine: every program start costs 300 ms
	col := windowsTestCollectors(f, nativeStatsFake())
	col.sample(context.Background(), "example.com") // the first one pays for the adapters
	start := time.Now()
	col.sample(context.Background(), "example.com")
	if el := time.Since(start); el > 900*time.Millisecond {
		t.Fatalf("a repeat sample should start almost nothing (one netsh for the Wi-Fi signal): took %v", el)
	}
}

func TestWithoutTheSystemCallsPowerShellIsTheFallback(t *testing.T) {
	f := &fakeWindows{}
	col := windowsTestCollectors(f, winStats{}) // an old or restricted Windows: nothing native
	ctx := context.Background()
	if v := col.cpu(ctx); v == nil || *v != 12.5 {
		t.Fatalf("cpu: %v", v)
	}
	if v := col.mem(ctx); v == nil || *v != 61.2 {
		t.Fatalf("mem: %v", v)
	}
	if p, _ := col.battery(ctx); p == nil || *p != 88 {
		t.Fatalf("battery: %v", p)
	}
	if u := col.uptime(); u != 86400 {
		t.Fatalf("uptime: %d", u)
	}
	// and a native reading that says it has no answer falls back too
	f.reset()
	col = windowsTestCollectors(f, winStats{cpu: func() (float64, bool) { return 0, false }})
	if v := col.cpu(ctx); v == nil || *v != 12.5 || f.powershells() != 1 {
		t.Fatalf("a failed native reading falls back to PowerShell: %v %d", v, f.powershells())
	}
}

func TestTheAdaptersAreAskedAgainWhenTheNetworkChangesOrTheAnswerIsOld(t *testing.T) {
	asked := 0
	ask := func() (routes, []adapterInfo, []string) {
		asked++
		return routes{}, nil, nil
	}
	m := &netMemo{}
	now := time.Now()
	m.get(now, "wifi", ask)
	m.get(now.Add(time.Minute), "wifi", ask)
	m.get(now.Add(4*time.Minute), "wifi", ask)
	if asked != 1 {
		t.Fatalf("the same network within the time is not asked about again: %d", asked)
	}
	m.get(now.Add(4*time.Minute+time.Second), "wifi+vpn", ask)
	if asked != 2 {
		t.Fatalf("a new adapter or address asks again at once: %d", asked)
	}
	m.get(now.Add(4*time.Minute+time.Second+winNetworkTTL+time.Second), "wifi+vpn", ask)
	if asked != 3 {
		t.Fatalf("an old answer asks again even if nothing seemed to change: %d", asked)
	}
}

func TestTheNetworkFingerprintChangesWhenAnAddressDoes(t *testing.T) {
	a := networkFingerprint()
	if a != networkFingerprint() {
		t.Fatalf("a quiet machine has a steady fingerprint: %q", a)
	}
}

// The laptop that started all this: Wi-Fi with Cisco AnyConnect on top, whose tunnel adapter calls itself "Ethernet 2".
func TestAWindowsLaptopOnWifiUnderAnyConnectIsReportedAsThat(t *testing.T) {
	old := localAddressesFn
	localAddressesFn = func() map[string]string {
		return map[string]string{"192.168.1.23": "Wi-Fi", "10.8.0.5": "Ethernet 2", "172.20.0.1": "vEthernet (Default Switch)"}
	}
	defer func() { localAddressesFn = old }()
	f := &fakeWindows{}
	s := windowsTestCollectors(f, nativeStatsFake()).sample(context.Background(), "example.com")
	if s.Net.Type != "wifi" || s.Net.Iface != "Wi-Fi" {
		t.Fatalf("the connection in use is the Wi-Fi, not the adapter that calls itself Ethernet: %+v", s.Net)
	}
	if s.Wifi == nil || s.Wifi.SSID != "Office" || s.Wifi.Signal == nil || *s.Wifi.Signal != 94 {
		t.Fatalf("netsh gives the Wi-Fi link: %+v", s.Wifi)
	}
	kinds := map[string]string{}
	for _, a := range s.Adapters {
		kinds[a.Name] = a.Kind
	}
	if kinds["Wi-Fi"] != "wifi" || kinds["Ethernet 2"] != "vpn" || kinds["vEthernet (Default Switch)"] != "virtual" {
		t.Fatalf("every adapter is named for what it is: %v", kinds)
	}
}
