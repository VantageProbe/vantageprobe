package main

import (
	"archive/tar"
	"compress/gzip"
	"crypto/tls"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
)

func TestTheChoicesBecomePlaywrightConfiguration(t *testing.T) {
	top, use := pwOverrides(map[string]any{
		"pw_video": "always", "pw_trace": "off", "pw_timeout_test": float64(90), "pw_timeout_expect": float64(7), "pw_timeout_action": float64(12),
		"pw_timeout_navigation": float64(20), "pw_locale": "fr-FR", "pw_timezone": "Europe/Paris", "pw_color_scheme": "dark",
	})
	if top["timeout"] != 90000 || top["expect"].(map[string]any)["timeout"] != 7000 {
		t.Fatalf("%v", top)
	}
	for k, want := range map[string]any{"video": "on", "trace": "off", "actionTimeout": 12000, "navigationTimeout": 20000, "locale": "fr-FR", "timezoneId": "Europe/Paris", "colorScheme": "dark"} {
		if use[k] != want {
			t.Errorf("%s: %v, want %v", k, use[k], want)
		}
	}
	if _, u := pwOverrides(map[string]any{"pw_video": "on-failure"}); u["video"] != "retain-on-failure" {
		t.Fatalf("%v", u)
	}
}

func TestNothingChosenChangesNothing(t *testing.T) {
	top, use := pwOverrides(map[string]any{})
	if len(top) != 0 || len(use) != 0 {
		t.Fatal("no choice, no override")
	}
	// values that are not choices are ignored, not passed on to Playwright
	top, use = pwOverrides(map[string]any{"pw_video": "bogus", "pw_color_scheme": "neon", "pw_timeout_test": float64(-5), "pw_timeout_action": "x"})
	if len(top) != 0 || len(use) != 0 {
		t.Fatalf("%v %v", top, use)
	}
	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(k, "") // a proxy in the environment is a reason for the overlay of its own
	}
	dir := t.TempDir()
	if p, err := writeNetConfig(dir, 1, Check{Type: "browser", Config: map[string]any{}}); err != nil || p != "" {
		t.Fatalf("no overlay file when there is nothing to add: %q %v", p, err)
	}
}

func TestTheOverlayCarriesTheChoicesOnTopOfTheRepositorysConfiguration(t *testing.T) {
	dir := t.TempDir()
	p, err := writeNetConfig(dir, 7, Check{Type: "browser", Config: map[string]any{"pw_timeout_test": float64(60), "pw_video": "off", "pw_timeout_navigation": float64(15)}})
	if err != nil || p == "" {
		t.Fatalf("%q %v", p, err)
	}
	b, _ := os.ReadFile(p)
	src := string(b)
	for _, want := range []string{"import base from './playwright.config'", `"timeout":60000`, `"video":"off"`, `"navigationTimeout":15000`, "...(cfg.expect || {})", "projects:"} {
		if !strings.Contains(src, want) {
			t.Errorf("the overlay lacks %q:\n%s", want, src)
		}
	}
	if st, _ := os.Stat(p); runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 { // Windows reports no owner-only modes
		t.Fatal("owner only: it can hold proxy credentials")
	}
}

func TestWhichScreenshotsAreKept(t *testing.T) {
	t.Setenv("MONITOR_SCREENSHOTS", "")
	if screenshotMode(map[string]any{}) != "all" {
		t.Fatal("what the test asks for is kept by default: a screenshot taken on purpose is the author's choice")
	}
	t.Setenv("MONITOR_SCREENSHOTS", "failure")
	if screenshotMode(map[string]any{}) != "failure" {
		t.Fatal("the agent's own choice when the check has none")
	}
	if screenshotMode(map[string]any{"pw_screenshots": "all"}) != "all" {
		t.Fatal("the check's choice wins over the agent's")
	}
	t.Setenv("MONITOR_SCREENSHOTS", "all")
	if screenshotMode(map[string]any{"pw_screenshots": "failure"}) != "failure" {
		t.Fatal("only an explicit choice drops what the test asks for")
	}
	if screenshotMode(map[string]any{"pw_screenshots": "nonsense"}) != "all" {
		t.Fatal("not a choice: ignored")
	}
}

func TestOnlyThePicturesATestTookAreKeptForAPassingRun(t *testing.T) {
	d := t.TempDir()
	write := func(rel string) {
		p := filepath.Join(d, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{"html/index.html", "html/data/copy.png", "test-results/x-chromium/trace.zip", "metrics/runs.jsonl"} {
		write(f)
	}
	if hasTestPicture(d) {
		t.Fatal("a run with only a report, a copy of a picture in the report and a trace has no pictures of its own")
	}
	write("test-results/x-chromium/after-save.png")
	write("test-results/x-chromium/Form filled.PNG")
	// Playwright copies each attached picture into attachments/ under a hashed name: the same pictures again, which are neither kept nor shown twice
	write("test-results/x-chromium/attachments/after-save-65707bf0915d574f6500fbef049b1b6e3de54628.png")
	write("test-results/x-chromium/attachments/Form filled-9e300290628cb518627b596f13ebde7bc2bb9f75.png")
	if !hasTestPicture(d) {
		t.Fatal("a picture in the test's output folder is the test's own")
	}
	p, err := tarGzFiltered(d, isTestPicture)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(p)
	got := listNames(t, p)
	sort.Strings(got)
	want := []string{"test-results/", "test-results/x-chromium/", "test-results/x-chromium/Form filled.PNG", "test-results/x-chromium/after-save.png"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("only the pictures and the folders they sit in: got %v, want %v", got, want)
	}
}

func listNames(t *testing.T, path string) []string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	var names []string
	for {
		h, err := tr.Next()
		if err != nil {
			return names
		}
		names = append(names, h.Name)
	}
}

func TestNetworkProfileIsOnlyOneTheRuntimeKnows(t *testing.T) {
	for in, want := range map[string]string{"slow-4g": "slow-4g", " Fast-4G ": "fast-4g", "slow-3g": "slow-3g", "": "", "dialup": "", "3g": ""} {
		if got := networkProfile(map[string]any{"pw_network": in}); got != want {
			t.Errorf("%q: got %q want %q", in, got, want)
		}
	}
	if networkProfile(map[string]any{}) != "" {
		t.Error("not set means the agent's own connection")
	}
}

func TestLocationAgentHeadersAndSignInBecomeBrowserSettings(t *testing.T) {
	_, use := pwOverrides(map[string]any{
		"pw_geolocation":      "48.8566, 2.3522",
		"pw_user_agent":       "Mozilla/5.0 VantageProbeMonitor",
		"pw_headers":          "X-Monitor: vantageprobe\nX-Edge-Key: k-1\nX-Missing: {{secret.NOPE}}\nnot a header",
		"pw_http_credentials": "monitor:s3cret:with-colon",
	})
	geo, _ := use["geolocation"].(map[string]float64)
	if geo["latitude"] != 48.8566 || geo["longitude"] != 2.3522 {
		t.Fatalf("geolocation %v", use["geolocation"])
	}
	if p, _ := use["permissions"].([]string); len(p) != 1 || p[0] != "geolocation" {
		t.Fatalf("the page may ask for the location: %v", use["permissions"])
	}
	if use["userAgent"] != "Mozilla/5.0 VantageProbeMonitor" {
		t.Fatalf("user agent %v", use["userAgent"])
	}
	h, _ := use["extraHTTPHeaders"].(map[string]string)
	if len(h) != 2 || h["X-Monitor"] != "vantageprobe" || h["X-Edge-Key"] != "k-1" {
		t.Fatalf("headers %v (an unfilled secret and a line that is not a header are left out)", h)
	}
	if c, _ := use["httpCredentials"].(map[string]string); c["username"] != "monitor" || c["password"] != "s3cret:with-colon" {
		t.Fatalf("credentials %v", use["httpCredentials"])
	}
	_, use = pwOverrides(map[string]any{"pw_geolocation": "91, 0", "pw_http_credentials": "monitor:{{secret.SITE_PASSWORD}}"})
	if use["geolocation"] != nil || use["httpCredentials"] != nil {
		t.Fatalf("an impossible place and an unfilled password are not used: %v", use)
	}
}

func TestBlockedAndMappedHostsBecomeChromiumResolverRules(t *testing.T) {
	got := hostRules(map[string]any{
		"pw_block": "*.doubleclick.net\nwww.googletagmanager.com\nnot a host!",
		"pw_hosts": "shop.example.com 203.0.113.10\nv6.example.com 2001:db8::1\nbroken",
	})
	want := "MAP *.doubleclick.net ~NOTFOUND, MAP www.googletagmanager.com ~NOTFOUND, MAP shop.example.com 203.0.113.10, MAP v6.example.com [2001:db8::1]"
	if got != want {
		t.Fatalf("rules\n got %s\nwant %s", got, want)
	}
	dir := t.TempDir()
	p, err := writeNetConfig(dir, 3, Check{Config: map[string]any{"pw_block": "ads.example", "pw_headers": "X-Monitor: 1", "_traceparent": "00-abc-def-01"}})
	if err != nil || p == "" {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	src := string(b)
	for _, s := range []string{`--host-resolver-rules=MAP ads.example ~NOTFOUND`, `"X-Monitor":"1"`, `"traceparent":"00-abc-def-01"`, `...eng([cfg.use, p.use])`} {
		if !strings.Contains(src, s) {
			t.Errorf("the overlay lacks %s:\n%s", s, src)
		}
	}
}

// The overlay is loaded by Playwright itself, with and without launch arguments, on top of a
// configuration that has its own: a config that throws on load fails every browser run.
func TestPlaywrightLoadsTheOverlay(t *testing.T) {
	mods, _ := filepath.Abs("../tests/node_modules")
	if _, err := os.Stat(filepath.Join(mods, "@playwright", "test")); err != nil {
		t.Skip("no Playwright install beside the agent")
	}
	for _, tc := range []struct {
		name string
		cfg  map[string]any
		want []string
	}{
		{"no launch arguments", map[string]any{"_traceparent": "00-a-b-01"}, []string{`"args":["--own-flag"]`, `"traceparent":"00-a-b-01"`}},
		{"blocked hosts", map[string]any{"pw_block": "ads.example", "pw_headers": "X-Monitor: 1"}, []string{`"args":["--own-flag","--host-resolver-rules=MAP ads.example ~NOTFOUND"]`, `"X-Monitor":"1"`}},
		// another engine: the repository's Chromium flags are dropped (they would not start it), and blocking moves to the runtime
		{"firefox", map[string]any{"pw_browser": "firefox", "pw_block": "ads.example"}, []string{`"l":{}`, `"b":"firefox"`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			os.Symlink(mods, filepath.Join(dir, "node_modules"))
			os.WriteFile(filepath.Join(dir, "playwright.config.ts"), []byte("export default { use: { launchOptions: { args: ['--own-flag'] } }, projects: [{ name: 'chromium', use: {} }] };\n"), 0o644)
			os.WriteFile(filepath.Join(dir, "show.spec.ts"), []byte("import { test } from '@playwright/test';\ntest('show', () => { const u: any = test.info().project.use; console.log('USE ' + JSON.stringify({ l: u.launchOptions, h: u.extraHTTPHeaders, b: u.browserName })); });\n"), 0o644)
			p, err := writeNetConfig(dir, 1, Check{Config: tc.cfg})
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(filepath.Join(mods, ".bin", "playwright"), "test", "-c", p, "--reporter=line")
			cmd.Dir = dir
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("Playwright could not use the overlay: %v\n%s", err, out)
			}
			for _, w := range tc.want {
				if !strings.Contains(string(out), w) {
					t.Errorf("missing %s in\n%s", w, out)
				}
			}
		})
	}
}

func TestAnotherEngineGetsItsNameAndNoChromiumOnlySettings(t *testing.T) {
	cfg := map[string]any{"pw_browser": "webkit", "pw_block": "*.ads.example\nbad host!", "pw_hosts": "a.example 192.0.2.1", "pw_network": "slow-3g"}
	if _, use := pwOverrides(cfg); use["browserName"] != "webkit" {
		t.Fatalf("browserName %v", use["browserName"])
	}
	if r := hostRules(cfg); r != "" {
		t.Fatalf("Chromium's resolver rules are not for WebKit: %q", r)
	}
	if b := blockedHosts(cfg); b != "*.ads.example" {
		t.Fatalf("the runtime blocks %q", b)
	}
	if p := networkProfile(cfg); p != "" {
		t.Fatalf("WebKit cannot be slowed: %q", p)
	}
	if _, use := pwOverrides(map[string]any{"pw_browser": "netscape"}); use["browserName"] != nil {
		t.Fatal("an engine that is not one of the three is not used")
	}
	if blockedHosts(map[string]any{"pw_block": "ads.example"}) != "" {
		t.Fatal("Chromium blocks in its name lookup, not in the runtime")
	}
}

// A browser check offers its client certificate to a site that demands one, in each engine: the page loads with it, and the run fails clearly
// (before any browser starts) when the secret was not provided or the certificate is unusable.
func TestBrowserPresentsTheClientCertificateInEveryEngine(t *testing.T) {
	mods, _ := filepath.Abs("../tests/node_modules")
	if _, err := os.Stat(filepath.Join(mods, "@playwright", "test")); err != nil {
		t.Skip("no Playwright install beside the agent")
	}
	certPEM, keyPEM, _ := selfSigned(t, "browser-monitor", true)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "<h1>hello %s</h1>", r.TLS.PeerCertificates[0].Subject.CommonName)
	}))
	srv.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	srv.StartTLS()
	defer srv.Close()

	for _, engine := range []string{"chromium", "firefox", "webkit"} {
		t.Run(engine, func(t *testing.T) {
			dir := t.TempDir()
			os.Symlink(mods, filepath.Join(dir, "node_modules"))
			os.WriteFile(filepath.Join(dir, "playwright.config.ts"), []byte("export default { projects: [{ name: 'chromium', use: { browserName: 'chromium' } }] };\n"), 0o644)
			os.WriteFile(filepath.Join(dir, "show.spec.ts"), []byte("import { test } from '@playwright/test';\ntest('show', async ({ page }) => { await page.goto(process.env.URL!); console.log('PAGE ' + (await page.textContent('h1'))); });\n"), 0o644)
			p, err := writeNetConfig(dir, 1, Check{Target: srv.URL + "/", Config: map[string]any{"pw_browser": engine, "pw_client_cert": certPEM, "pw_client_key": keyPEM, "insecure_tls": true}})
			if err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(filepath.Join(mods, ".bin", "playwright"), "test", "-c", p, "--reporter=line")
			cmd.Dir = dir
			cmd.Env = append(os.Environ(), "URL="+srv.URL+"/")
			out, err := cmd.CombinedOutput()
			if strings.Contains(string(out), "Executable doesn't exist") {
				t.Skipf("%s is not installed here", engine)
			}
			if err != nil || !strings.Contains(string(out), "PAGE hello browser-monitor") {
				t.Fatalf("the site did not get the certificate: %v\n%s", err, out)
			}
		})
	}
	if _, err := writeNetConfig(t.TempDir(), 2, Check{Target: srv.URL, Config: map[string]any{"pw_client_cert": "{{secret.CLIENT_CERT}}", "pw_client_key": keyPEM}}); err == nil || !strings.Contains(err.Error(), "secret.CLIENT_CERT") {
		t.Fatalf("an unprovided secret: %v", err)
	}
	if _, err := writeNetConfig(t.TempDir(), 3, Check{Target: srv.URL, Config: map[string]any{"pw_client_cert": certPEM, "pw_client_key": "not a key"}}); err == nil || !strings.Contains(err.Error(), "could not be used") {
		t.Fatalf("an unusable key: %v", err)
	}
}

func TestFilmstripOnlyWhenChosen(t *testing.T) {
	cases := []struct {
		cfg  map[string]any
		live bool
		want bool
	}{
		{map[string]any{}, true, false},
		{map[string]any{}, false, false},
		{map[string]any{"pw_filmstrip": "manual"}, true, true},
		{map[string]any{"pw_filmstrip": "manual"}, false, false},
		{map[string]any{"pw_filmstrip": "always"}, false, true},
		{map[string]any{"pw_filmstrip": "off", "filmstrip": true}, true, false},
		{map[string]any{"filmstrip": true}, false, true},
	}
	for i, c := range cases {
		if got := filmstripOn(c.cfg, c.live); got != c.want {
			t.Errorf("case %d: filmstripOn(%v, live=%v) = %v, want %v", i, c.cfg, c.live, got, c.want)
		}
	}
}

func TestBrowserFollowsThePACFileInChromiumAndFirefox(t *testing.T) {
	mods, _ := filepath.Abs("../tests/node_modules")
	if _, err := os.Stat(filepath.Join(mods, "@playwright", "test")); err != nil {
		t.Skip("no Playwright install beside the agent")
	}
	// a forward proxy that answers for any site, and a PAC file that sends only *.pac.test to it: shop.pac.test does not exist, so the page
	// loads only if the browser went through the proxy the PAC file chose
	var hits atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		fmt.Fprintf(w, "<h1>via proxy for %s</h1>", r.Host)
	}))
	defer proxy.Close()
	pac := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/x-ns-proxy-autoconfig")
		fmt.Fprintf(w, `function FindProxyForURL(url, host) { if (shExpMatch(host, "*.pac.test")) return "PROXY %s"; return "DIRECT"; }`, strings.TrimPrefix(proxy.URL, "http://"))
	}))
	defer pac.Close()

	for _, engine := range []string{"chromium", "firefox"} {
		t.Run(engine, func(t *testing.T) {
			dir := t.TempDir()
			os.Symlink(mods, filepath.Join(dir, "node_modules"))
			os.WriteFile(filepath.Join(dir, "playwright.config.ts"), []byte("export default { projects: [{ name: 'chromium', use: { browserName: 'chromium' } }] };\n"), 0o644)
			os.WriteFile(filepath.Join(dir, "show.spec.ts"), []byte("import { test } from '@playwright/test';\ntest('show', async ({ page }) => { await page.goto('http://shop.pac.test/'); console.log('PAGE ' + (await page.textContent('h1'))); });\n"), 0o644)
			p, err := writeNetConfig(dir, 1, Check{Target: "http://shop.pac.test/", Config: map[string]any{"pw_browser": engine, "pw_proxy_pac": pac.URL + "/proxy.pac"}})
			if err != nil {
				t.Fatal(err)
			}
			before := hits.Load()
			cmd := exec.Command(filepath.Join(mods, ".bin", "playwright"), "test", "-c", p, "--reporter=line")
			cmd.Dir = dir
			out, err := cmd.CombinedOutput()
			if strings.Contains(string(out), "Executable doesn't exist") {
				t.Skipf("%s is not installed here", engine)
			}
			if err != nil || !strings.Contains(string(out), "PAGE via proxy for shop.pac.test") || hits.Load() == before {
				t.Fatalf("the browser did not follow the PAC file: %v\n%s", err, out)
			}
		})
	}
	// a proxy the check names itself is more specific than the team's PAC file
	if got := pacURL(Check{Config: map[string]any{"proxy": "direct", "pw_proxy_pac": pac.URL}}); got != "" {
		t.Fatalf("a check's own proxy beats the PAC file, got %q", got)
	}
	if px, bypass, _ := browserNet(Check{Config: map[string]any{"proxy": "http://p.corp:3128", "pw_proxy_bypass": "*.corp.example\nintranet"}}); px != "http://p.corp:3128" || bypass != "*.corp.example,intranet" {
		t.Fatalf("bypass list: %q %q", px, bypass)
	}
}
