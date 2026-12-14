package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseLinux(t *testing.T) {
	route := "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n" +
		"eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" +
		"eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n"
	if r := chooseRoutes(parseProcNetRoutes(route, func(string) bool { return false })); r.Primary.IP != "192.168.1.1" || r.Primary.Iface != "eth0" {
		t.Fatalf("%+v", r.Primary)
	}
	if r := chooseRoutes(parseProcNetRoutes("Iface\tDestination\tGateway\tFlags\nlo\t0001A8C0\t00000000\t0001\n", func(string) bool { return false })); r.Primary.IP != "" {
		t.Fatal("no default route, no gateway")
	}
	iw := "Connected to 1c:ed:6f:12:34:56 (on wlan0)\n\tSSID: Office-5G\n\tfreq: 5180\n\tRX: 123 bytes\n\tsignal: -62 dBm\n\trx bitrate: 866.7 MBit/s VHT-MCS 9\n\ttx bitrate: 780.0 MBit/s\n"
	w := parseIwLink(iw)
	if w == nil || w.SSID != "Office-5G" || *w.RSSI != -62 || *w.Signal != 76 || w.Channel != 36 || w.Band != "5 GHz" || w.LinkMbp != 866.7 {
		t.Fatalf("%+v", w)
	}
	if parseIwLink("Not connected.\n") != nil {
		t.Fatal("not connected")
	}
	if w := parseNmcliWifi("no:Other:40:1:54 Mbit/s\nyes:Cafe:71:6:130 Mbit/s\n"); w == nil || w.SSID != "Cafe" || *w.Signal != 71 || w.Channel != 6 || w.LinkMbp != 130 || *w.RSSI != -65 {
		t.Fatalf("%+v", w)
	}
	idle, total, ok := parseProcStat("cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 1 1 1")
	if !ok || idle != 850 || total != 1000 {
		t.Fatalf("%v %v", idle, total)
	}
	if m := parseMeminfo("MemTotal:       16000000 kB\nMemFree: 1\nMemAvailable:    4000000 kB\n"); m == nil || *m != 75 {
		t.Fatalf("%v", m)
	}
}

func TestWifiAccessPoint(t *testing.T) {
	if w := parseIwLink("Connected to 1C:ED:6F:12:34:56 (on wlan0)\n\tSSID: Office\n\tfreq: 5180\n\tsignal: -60 dBm\n"); w == nil || w.BSSID != "1c:ed:6f:12:34:56" {
		t.Fatalf("iw: %+v", w)
	}
	// nmcli's terse form escapes the colons inside a value, and an answer from before the access point was asked for still reads
	if w := parseNmcliWifi("no:Other:40:1:54 Mbit/s:AA\\:AA\\:AA\\:AA\\:AA\\:AA\nyes:Cafe\\: Guest:71:6:130 Mbit/s:1C\\:ED\\:6F\\:12\\:34\\:56\n"); w == nil || w.SSID != "Cafe: Guest" || w.BSSID != "1c:ed:6f:12:34:56" || w.Channel != 6 {
		t.Fatalf("nmcli: %+v", w)
	}
	if w := parseNmcliWifi("yes:Cafe:71:6:130 Mbit/s\n"); w == nil || w.BSSID != "" || w.SSID != "Cafe" {
		t.Fatalf("an older answer: %+v", w)
	}
	if w := parseAirportI("     agrCtlRSSI: -71\n           SSID: Home\n          BSSID: 3C:22:FB:0A:0B:0C\n        channel: 44,1\n"); w == nil || w.BSSID != "3c:22:fb:0a:0b:0c" {
		t.Fatalf("airport: %+v", w)
	}
	if w := parseNetshWlan("    State : connected\n    SSID : Corp\n    AP BSSID : AA-BB-CC-DD-EE-FF\n    Signal : 80%\n"); w == nil || w.BSSID != "aa:bb:cc:dd:ee:ff" {
		t.Fatalf("newer netsh: %+v", w)
	}
	for _, bad := range []string{"", "00:11", "zz:bb:cc:dd:ee:ff", "aabbccddeeff00112"} {
		if normBSSID(bad) != "" {
			t.Fatalf("%q is not an address", bad)
		}
	}
}

func TestParseMacOS(t *testing.T) {
	air := "     agrCtlRSSI: -71\n     agrExtRSSI: 0\n    agrCtlNoise: -92\n          state: running\n        lastTxRate: 351\n           SSID: Home WiFi\n        channel: 44,80\n"
	w := parseAirportI(air)
	if w == nil || w.SSID != "Home WiFi" || *w.RSSI != -71 || w.LinkMbp != 351 || w.Channel != 44 || w.Band != "5 GHz" {
		t.Fatalf("%+v", w)
	}
	if parseAirportI("AirPort: Off\n") != nil {
		t.Fatal("wifi off")
	}
	if gw, ifc := parseDarwinRoute("   route to: default\ndestination: default\n       mask: default\n    gateway: 10.0.0.1\n  interface: en0\n"); gw != "10.0.0.1" || ifc != "en0" {
		t.Fatalf("%s %s", gw, ifc)
	}
	// two samples, as `top -l 2 -s 1` prints them: the first has no baseline and says everything is busy, the second is the reading
	twoSamples := "Processes: 392 total, 3 running\n2026/11/28 00:29:43\nLoad Avg: 2.35, 2.07, 1.98\nCPU usage: 100.0% user, 0.0% sys, 0.0% idle\nSharedLibs: 1M\n\nProcesses: 392 total, 2 running\n2026/11/28 00:29:44\nCPU usage: 3.20% user, 5.10% sys, 91.70% idle\nSharedLibs: 1M"
	if c := parseTopCPU(twoSamples); c == nil || *c != 8.3 {
		t.Fatalf("the last sample is the reading, not the first: %v", c)
	}
	if c := parseTopCPU("Processes: 400 total\nCPU usage: 3.20% user, 5.10% sys, 91.70% idle\nSharedLibs: 1M"); c == nil || *c != 8.3 {
		t.Fatalf("%v", c)
	}
	vm := "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               20000.\nPages active:                            500000.\nPages inactive:                          180000.\nPages speculative:                        20000.\n"
	if m := parseVMStat(vm, 16*1024*1024*1024); m == nil || *m < 78 || *m > 80 {
		t.Fatalf("%v", m)
	}
	pct, ch := parsePmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; discharging; 3:40 remaining present: true")
	if pct == nil || *pct != 64 || *ch {
		t.Fatalf("%v %v", pct, ch)
	}
}

func TestParseWindows(t *testing.T) {
	netsh := "    Name                   : Wi-Fi\n    State                  : connected\n    SSID                   : CorpNet\n    BSSID                  : aa:bb:cc:dd:ee:ff\n    Radio type             : 802.11ac\n    Channel                : 149\n    Receive rate (Mbps)    : 433.3\n    Transmit rate (Mbps)   : 390\n    Signal                 : 82%\n"
	w := parseNetshWlan(netsh)
	if w == nil || w.SSID != "CorpNet" || *w.Signal != 82 || *w.RSSI != -59 || w.LinkMbp != 433.3 || w.Channel != 149 || w.Band != "5 GHz" {
		t.Fatalf("%+v", w)
	}
	if parseNetshWlan("    Name : Wi-Fi\n    State : disconnected\n") != nil {
		t.Fatal("disconnected")
	}
	route := "Network Destination        Netmask          Gateway       Interface  Metric\n          0.0.0.0          0.0.0.0     192.168.0.1   192.168.0.55     50\n          0.0.0.0          0.0.0.0       10.8.0.1       10.8.0.2      9\n"
	if gw := parseWinRoute(route); gw != "10.8.0.1" {
		t.Fatalf("the lowest metric wins: %s", gw)
	}
}

func TestVPNAndNetTypes(t *testing.T) {
	for _, n := range []string{"tun0", "utun3", "wg0", "ppp0", "Cisco AnyConnect", "GlobalProtect", "tailscale0"} {
		if vpnInterface([]string{"eth0", n}) != n {
			t.Fatalf("%s should look like a VPN", n)
		}
	}
	for _, n := range []string{"eth0", "en0", "wlan0", "Wi-Fi", "Ethernet 2", "docker0"} {
		if vpnInterface([]string{n}) != "" {
			t.Fatalf("%s is not a VPN", n)
		}
	}
	for n, want := range map[string]string{"wlan0": "wifi", "wlp3s0": "wifi", "en0": "ethernet", "eth0": "ethernet", "wwan0": "cellular", "Wi-Fi": "wifi", "br0": "other"} {
		if got := netTypeFor(n, false); got != want {
			t.Fatalf("%s: %s want %s", n, got, want)
		}
	}
	if netTypeFor("en1", true) != "wifi" {
		t.Fatal("a wireless interface is wifi whatever it is called")
	}
}

func TestBand(t *testing.T) {
	for mhz, want := range map[int][2]any{2412: {1, "2.4 GHz"}, 2462: {11, "2.4 GHz"}, 5180: {36, "5 GHz"}, 5745: {149, "5 GHz"}, 5955: {1, "6 GHz"}} {
		if channelOf(mhz) != want[0] || bandOf(mhz) != want[1] {
			t.Fatalf("%d: %d %s", mhz, channelOf(mhz), bandOf(mhz))
		}
	}
}

// A fake control plane: enrollment, then check-ins that hand out one http test.
type fakeCP struct {
	mu       sync.Mutex
	enrolled int
	checkins []map[string]any
	target   string
	revoke   bool
}

func (f *fakeCP) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/endpoint/enroll", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Enroll string         `json:"enroll_token"`
			Device map[string]any `json:"device"`
		}
		json.NewDecoder(r.Body).Decode(&in)
		if in.Enroll != "team-token" {
			http.Error(w, "bad token", 401)
			return
		}
		f.mu.Lock()
		f.enrolled++
		f.mu.Unlock()
		json.NewEncoder(w).Encode(map[string]any{"device_id": "dev-1", "token": "ep_secret"})
	})
	mux.HandleFunc("/api/v1/endpoint/checkin", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer ep_secret" || f.revoke {
			http.Error(w, "revoked", 401)
			return
		}
		var in map[string]any
		json.NewDecoder(r.Body).Decode(&in)
		f.checkins = append(f.checkins, in)
		json.NewEncoder(w).Encode(map[string]any{"interval_seconds": 10, "dns_probe": "localhost",
			"tests": []any{map[string]any{"id": "t-home", "type": "http", "target": f.target, "interval_seconds": 30, "timeout_seconds": 5, "config": map[string]any{}}}})
	})
	return mux
}

func TestEndpointEnrollsReportsAndRunsTests(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer site.Close()
	cp := &fakeCP{target: site.URL}
	srv := httptest.NewServer(cp.handler())
	defer srv.Close()
	state := filepath.Join(t.TempDir(), "state", "endpoint.json")
	t.Setenv("ENDPOINT_STATE", state)
	e := &endpointAgent{url: srv.URL, statePth: state, enroll: "team-token", client: srv.Client(), col: osCollectors(), lastRun: map[string]time.Time{}, interval: time.Minute, dnsProbe: "localhost"}
	// Three check-ins. On Windows each one starts PowerShell for the adapters (and the first also for the hardware), and on a
	// cold CI machine one start can take several seconds, so 40 seconds was sometimes not enough there. A real agent's
	// check-in has no such limit: a slow one is only late.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if cp.enrolled != 1 || len(cp.checkins) != 1 || e.interval != 10*time.Second || len(e.tests) != 1 {
		t.Fatalf("%+v %v", cp, e.tests)
	}
	if b, err := os.ReadFile(state); err != nil || !strings.Contains(string(b), "ep_secret") {
		t.Fatalf("the device token should be saved: %v", err)
	}
	if runtime.GOOS == "windows" {
		// Go ignores mode bits on Windows: the access list must have been narrowed to the owner.
		out, _ := exec.Command("icacls", state).CombinedOutput()
		for _, bad := range []string{"Everyone", `BUILTIN\Users`, "Authenticated Users"} {
			if strings.Contains(string(out), bad) {
				t.Fatalf("the token file must not be readable by %s:\n%s", bad, out)
			}
		}
	} else if fi, _ := os.Stat(state); fi.Mode().Perm() != 0o600 {
		t.Fatalf("the token file must be private: %v", fi.Mode())
	}
	first := cp.checkins[0]["samples"].([]any)[0].(map[string]any)
	if first["net"] == nil || first["ts"] == nil || first["cpu_pct"] == nil || first["mem_pct"] == nil {
		t.Fatalf("a real Linux sample should carry network, CPU and memory: %v", first)
	}
	if first["dns_ms"] == nil {
		t.Fatalf("the DNS probe should have resolved localhost: %v", first)
	}
	// second tick: the test the control plane handed out runs, and its result is reported
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	res, _ := cp.checkins[1]["results"].([]any)
	if len(res) != 1 || res[0].(map[string]any)["status"] != "passed" || res[0].(map[string]any)["test_id"] != "t-home" {
		t.Fatalf("%v", cp.checkins[1])
	}
	// the test is not due again for 30 seconds
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if r, _ := cp.checkins[2]["results"].([]any); len(r) != 0 {
		t.Fatalf("not due yet: %v", r)
	}
	if cp.enrolled != 1 {
		t.Fatal("it must not enroll again")
	}
}

func TestEndpointBuffersWhileOfflineAndHandlesRevocation(t *testing.T) {
	cp := &fakeCP{target: "http://127.0.0.1:1"}
	srv := httptest.NewServer(cp.handler())
	state := filepath.Join(t.TempDir(), "endpoint.json")
	e := &endpointAgent{url: srv.URL, statePth: state, enroll: "team-token", client: srv.Client(), col: collectors{ifaces: func() []string { return nil }}, lastRun: map[string]time.Time{}, interval: time.Minute}
	ctx := context.Background()
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	srv.Close() // the control plane goes away: samples pile up instead of being lost
	for i := 0; i < 3; i++ {
		if err := e.tick(ctx); err == nil {
			t.Fatal("an unreachable control plane is an error")
		}
	}
	if len(e.pendingS) != 3 {
		t.Fatalf("offline samples should be kept: %d", len(e.pendingS))
	}
	srv2 := httptest.NewServer(cp.handler())
	defer srv2.Close()
	e.url, e.client = srv2.URL, srv2.Client()
	e.state.ControlURL = srv2.URL
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if got := len(cp.checkins[len(cp.checkins)-1]["samples"].([]any)); got != 4 || len(e.pendingS) != 0 {
		t.Fatalf("the backlog should arrive in one go: %d", got)
	}
	cp.revoke = true
	if err := e.tick(ctx); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("%v", err)
	}
	if _, err := os.Stat(state); err == nil {
		t.Fatal("a revoked device must forget its token")
	}
	e.enroll = ""
	if err := e.tick(ctx); err == nil || !strings.Contains(err.Error(), "not enrolled") {
		t.Fatalf("without a team token it cannot re-enroll, and says so: %v", err)
	}
	// the buffer is bounded
	e.pendingS = make([]EndpointSample, 500)
	e.state.Token = "x"
	_ = e.tick(ctx)
	if len(e.pendingS) > 121 {
		t.Fatalf("%d", len(e.pendingS))
	}
}

func TestEndpointRejectsAWrongEnrollmentToken(t *testing.T) {
	cp := &fakeCP{}
	srv := httptest.NewServer(cp.handler())
	defer srv.Close()
	e := &endpointAgent{url: srv.URL, statePth: filepath.Join(t.TempDir(), "e.json"), enroll: "nope", client: srv.Client(), col: collectors{}, lastRun: map[string]time.Time{}, interval: time.Minute}
	if err := e.tick(context.Background()); err == nil || !strings.Contains(err.Error(), "enrolling") {
		t.Fatalf("%v", err)
	}
}

// The first sample is taken before the control plane has said which name to time DNS with. It must not time one of its own, or a network
// where outside names do not resolve records a DNS failure for every device on the day it is enrolled.
func TestTheFirstSampleDoesNotGuessWhichNameToResolve(t *testing.T) {
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer site.Close()
	cp := &fakeCP{target: site.URL}
	srv := httptest.NewServer(cp.handler())
	defer srv.Close()
	t.Setenv("ENDPOINT_STATE", filepath.Join(t.TempDir(), "state", "endpoint.json"))
	asked := []string{}
	col := collectors{
		ifaces: func() []string { return nil },
		dns: func(_ context.Context, name string) (*float64, string) {
			asked = append(asked, name)
			return f64Ptr(1), ""
		},
	}
	e := &endpointAgent{url: srv.URL, statePth: filepath.Join(t.TempDir(), "e.json"), enroll: "team-token", client: srv.Client(), col: col, lastRun: map[string]time.Time{}, interval: time.Minute}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if len(asked) != 0 {
		t.Fatalf("the first sample resolved %v before being told what to", asked)
	}
	if e.dnsProbe != "localhost" {
		t.Fatalf("the control plane's name is used from then on: %q", e.dnsProbe)
	}
	if err := e.tick(ctx); err != nil {
		t.Fatal(err)
	}
	if len(asked) != 1 || asked[0] != "localhost" {
		t.Fatalf("the second sample resolves the name it was given: %v", asked)
	}
}
