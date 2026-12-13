package main

import (
	"net"
	"regexp"
	"strconv"
	"strings"
)

// How a browser test runs, as the team and the check chose it (the pw_* settings the control plane puts in the job, see browsersettings.ts), turned
// into Playwright configuration. It is laid over the tests repository's own configuration by the overlay file (netconf.go), so a repository that has
// no such configuration, or an older one, runs the same.

func keepMode(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "off":
		return "off"
	case "always":
		return "on"
	case "on-failure":
		return "retain-on-failure"
	}
	return ""
}

// pwOverrides returns the top-level settings (the time limit of a test, of an expect) and the ones that go under "use". An empty result changes nothing.
func pwOverrides(cfg map[string]any) (top map[string]any, use map[string]any) {
	top, use = map[string]any{}, map[string]any{}
	ms := func(key string) (int, bool) {
		s := cfgInt(cfg, key, 0)
		return s * 1000, s > 0
	}
	if v, ok := ms("pw_timeout_test"); ok {
		top["timeout"] = v
	}
	if v, ok := ms("pw_timeout_expect"); ok {
		top["expect"] = map[string]any{"timeout": v}
	}
	if v, ok := ms("pw_timeout_action"); ok {
		use["actionTimeout"] = v
	}
	if v, ok := ms("pw_timeout_navigation"); ok {
		use["navigationTimeout"] = v
	}
	if m := keepMode(cfgString(cfg, "pw_video", "")); m != "" {
		use["video"] = m
	}
	if m := keepMode(cfgString(cfg, "pw_trace", "")); m != "" {
		use["trace"] = m
	}
	if e := browserEngine(cfg); e != "chromium" {
		use["browserName"] = e
	}
	if v := cfgString(cfg, "pw_locale", ""); v != "" {
		use["locale"] = v
	}
	if v := cfgString(cfg, "pw_timezone", ""); v != "" {
		use["timezoneId"] = v
	}
	switch v := cfgString(cfg, "pw_color_scheme", ""); v {
	case "light", "dark", "no-preference":
		use["colorScheme"] = v
	}
	// where the browser says it is: the page's geolocation API answers with this, and is allowed to ask
	if lat, lon, ok := parseGeo(cfgString(cfg, "pw_geolocation", "")); ok {
		use["geolocation"] = map[string]float64{"latitude": lat, "longitude": lon}
		use["permissions"] = []string{"geolocation"}
	}
	if v := strings.TrimSpace(cfgString(cfg, "pw_user_agent", "")); v != "" {
		use["userAgent"] = v
	}
	if h := headerLines(cfgString(cfg, "pw_headers", "")); len(h) > 0 {
		use["extraHTTPHeaders"] = h
	}
	// a site behind HTTP sign-in (basic or digest): "user:password", the password filled in from a secret before the run
	if v := cfgString(cfg, "pw_http_credentials", ""); v != "" && !secretRef.MatchString(v) {
		if user, pass, ok := strings.Cut(v, ":"); ok && user != "" {
			use["httpCredentials"] = map[string]string{"username": user, "password": pass}
		}
	}
	return top, use
}

// parseGeo reads "latitude, longitude" in degrees.
func parseGeo(v string) (lat, lon float64, ok bool) {
	a, b, found := strings.Cut(v, ",")
	if !found {
		return 0, 0, false
	}
	la, err1 := strconv.ParseFloat(strings.TrimSpace(a), 64)
	lo, err2 := strconv.ParseFloat(strings.TrimSpace(b), 64)
	if err1 != nil || err2 != nil || la < -90 || la > 90 || lo < -180 || lo > 180 {
		return 0, 0, false
	}
	return la, lo, true
}

// headerLines reads "Name: value" lines; a header whose secret was not filled in is left out rather than sent as {{secret.NAME}}.
func headerLines(v string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(v, "\n") {
		name, val, ok := strings.Cut(strings.TrimSpace(line), ":")
		name = strings.TrimSpace(name)
		if !ok || name == "" || secretRef.MatchString(val) {
			continue
		}
		out[name] = strings.TrimSpace(val)
	}
	return out
}

var hostPattern = regexp.MustCompile(`^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$`)

// hostRules is Chromium's --host-resolver-rules for the check: the hosts it blocks (third-party scripts, ads, analytics: they never load, so the page
// is measured without them) and the hosts it sends to a fixed address (a server behind a load balancer; a new site before the DNS change). With a proxy
// the proxy looks names up, and these rules do not apply.
func hostRules(cfg map[string]any) string {
	if browserEngine(cfg) != "chromium" {
		return "" // Chromium's own resolver; another engine blocks through the runtime (blockedHosts) and has no host mapping
	}
	var rules []string
	for _, line := range strings.Split(cfgString(cfg, "pw_block", ""), "\n") {
		if h := strings.TrimSpace(line); hostPattern.MatchString(h) {
			rules = append(rules, "MAP "+h+" ~NOTFOUND")
		}
	}
	for _, line := range strings.Split(cfgString(cfg, "pw_hosts", ""), "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && hostPattern.MatchString(f[0]) && net.ParseIP(f[1]) != nil {
			ip := f[1]
			if strings.Contains(ip, ":") {
				ip = "[" + ip + "]"
			}
			rules = append(rules, "MAP "+f[0]+" "+ip)
		}
	}
	return strings.Join(rules, ", ")
}

// screenshotMode is which screenshots the test takes are kept: the check's choice (or the team's), else the agent's own (MONITOR_SCREENSHOTS). The default keeps
// what the test asks for ("all"): a screenshot a test takes on purpose is its author's choice, and only an explicit "failure" drops them.
func screenshotMode(cfg map[string]any) string {
	switch v := cfgString(cfg, "pw_screenshots", ""); v {
	case "all", "failure":
		return v
	}
	return getenv("MONITOR_SCREENSHOTS", "all")
}

// browserEngine is the engine the check runs in: chromium unless the check or the team chose firefox or webkit.
func browserEngine(cfg map[string]any) string {
	switch v := strings.ToLower(strings.TrimSpace(cfgString(cfg, "pw_browser", ""))); v {
	case "firefox", "webkit":
		return v
	}
	return "chromium"
}

// blockedHosts is the check's hosts to block, for an engine without Chromium's resolver rules: the runtime and the fixture stop
// those requests in the browser (VANTAGEPROBE_BLOCK), so they never leave it.
func blockedHosts(cfg map[string]any) string {
	if browserEngine(cfg) == "chromium" {
		return ""
	}
	var hs []string
	for _, line := range strings.Split(cfgString(cfg, "pw_block", ""), "\n") {
		if h := strings.TrimSpace(line); hostPattern.MatchString(h) {
			hs = append(hs, h)
		}
	}
	return strings.Join(hs, ",")
}

// networkProfile is the connection speed a browser test is held to, when the check or the team chose one: only the names the runtime knows.
func networkProfile(cfg map[string]any) string {
	if browserEngine(cfg) != "chromium" {
		return "" // a Chrome developer-tools feature
	}
	switch v := strings.ToLower(strings.TrimSpace(cfgString(cfg, "pw_network", ""))); v {
	case "fast-4g", "slow-4g", "slow-3g":
		return v
	}
	return ""
}

// filmstripOn is whether a picture is taken after every step (the run timeline's filmstrip): the browser setting pw_filmstrip ("always",
// "manual" for runs started with Run now, "off"), or the older per-check filmstrip option, which meant every run. Off unless chosen.
func filmstripOn(cfg map[string]any, live bool) bool {
	switch cfgString(cfg, "pw_filmstrip", "") {
	case "always":
		return true
	case "manual":
		return live
	case "off":
		return false
	}
	return cfgBool(cfg, "filmstrip", false)
}
