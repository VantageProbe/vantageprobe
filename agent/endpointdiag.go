package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/user"
	"runtime"
	"strings"
)

const diagRawLimit = 6000 // bytes of each raw listing in the report

func clip(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\r", ""))
	if s == "" {
		return "(nothing: the command is blocked or printed nothing)"
	}
	if len(s) > diagRawLimit {
		return s[:diagRawLimit] + "\n... (cut)"
	}
	return s
}

// diagnoseReport says what the endpoint agent sees on this machine and what it made of it. It reads and prints; nothing is sent anywhere, so it
// is safe to run on any machine and to paste into a support request.
func diagnoseReport(s EndpointSample, hw *hardwareInfo, raw *winRaw, why []string) string {
	var b strings.Builder
	line := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	line("VantageProbe endpoint agent %s on %s/%s", version, runtime.GOOS, runtime.GOARCH)
	line("")
	line("== What the agent concluded ==")
	line("Connection: %s%s", orDash(s.Net.Type), withIface(s.Net.Iface))
	if s.Gateway != nil {
		line("Gateway: %s (%s)%s", s.Gateway.IP, orDash(s.Gateway.Probe), timing(s.Gateway))
	} else {
		line("Gateway: none found")
	}
	if s.VPN {
		line("VPN: %s%s", orDash(s.VPNIface), vpnGW(s.VPNGateway))
	} else {
		line("VPN: none")
	}
	if s.Wifi != nil {
		sig := "?"
		if s.Wifi.Signal != nil {
			sig = fmt.Sprintf("%d%%", *s.Wifi.Signal)
		}
		line("Wi-Fi: %s, signal %s, %s", orDash(s.Wifi.SSID), sig, orDash(s.Wifi.Band))
	} else {
		line("Wi-Fi: no details (the connection in use is not Wi-Fi, or the system did not say)")
	}
	line("")
	line("== Adapters that are up ==")
	if len(s.Adapters) == 0 {
		line("(none reported)")
	}
	for _, a := range s.Adapters {
		role := ""
		switch a.Role {
		case "main":
			role = "  <- in use"
		case "tunnel":
			role = "  <- VPN tunnel"
		}
		extra := ""
		if a.SSID != "" {
			extra = "  network " + a.SSID
		}
		line("%-28s %-9s %-16s gw %-15s%s%s", shorten(a.Name, 28), a.Kind, orDash(strings.Join(a.IPv4, ",")), orDash(a.Gateway), extra, role)
		if a.Desc != "" {
			line("    %s", a.Desc)
		}
	}
	if len(why) > 0 {
		line("")
		line("== Why ==")
		for _, w := range why {
			line("- %s", w)
		}
	}
	line("")
	line("== The machine ==")
	if hw == nil {
		line("(not available on this system)")
	} else {
		j, _ := json.MarshalIndent(hw, "", "  ")
		line("%s", j)
	}
	if raw != nil {
		line("")
		line("== What the system said (the input to the decision above) ==")
		for _, p := range []struct{ name, text string }{
			{"PowerShell adapters", raw.Adapters}, {"PowerShell routes", raw.Routes}, {"route print -4", raw.RoutePrint},
			{"ipconfig /all", raw.Ipconfig}, {"netsh wlan show interfaces", raw.Netsh},
		} {
			line("--- %s ---", p.name)
			line("%s", clip(p.text))
		}
	}
	return b.String()
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
func withIface(i string) string {
	if i == "" {
		return ""
	}
	return " (" + i + ")"
}
func shorten(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n-1] + "…"
}
func timing(g *gwInfo) string {
	if g.RTTMs == nil {
		return ", no answer"
	}
	s := fmt.Sprintf(", %.1f ms", *g.RTTMs)
	if g.LossPct != nil && *g.LossPct > 0 {
		s += fmt.Sprintf(", %.0f%% loss", *g.LossPct)
	}
	return s
}
func vpnGW(g *gwInfo) string {
	if g == nil {
		return " (a split tunnel: no gateway to time)"
	}
	return " through " + g.IP + timing(g)
}

// runDiagnose is `vantageprobe-agent diagnose`.
func runDiagnose(ctx context.Context) string {
	c := osCollectors()
	s := c.sample(ctx, "")
	var raw *winRaw
	var why []string
	if runtime.GOOS == "windows" {
		r := collectWindowsRaw(ctx, sh)
		raw = &r
		_, _, why = decideWindows(r)
	}
	return diagnoseReport(s, collectHardware(ctx), raw, why)
}

// runWhatSent prints, as JSON, one sample exactly as the agent would send it, and the device details sent when it enrolls, so a person (or a security
// review) can see what leaves the machine. It sends nothing. The signed-in user name is left out when ENDPOINT_REPORT_USER=false, as it is when sending.
func runWhatSent(ctx context.Context) string {
	s := osCollectors().sample(ctx, "")
	host, _ := os.Hostname()
	dev := map[string]any{"hostname": host, "os": runtime.GOOS, "arch": runtime.GOARCH, "version": version}
	if getenv("ENDPOINT_REPORT_USER", "true") != "false" {
		if u, err := user.Current(); err == nil {
			dev["username"] = u.Username
		}
	}
	out := map[string]any{"enrollment_device": dev, "sample": s, "hardware": collectHardware(ctx), "agent_usage": selfMeter.report()}
	b, _ := json.MarshalIndent(out, "", "  ")
	return "# What this agent sends to the control plane, once when it enrolls and then a sample like this every ENDPOINT_INTERVAL_SECONDS.\n" +
		"# Nothing here is sent by running this command. No browsing, traffic, files, screenshots or keystrokes are ever collected.\n" + string(b) + "\n"
}
