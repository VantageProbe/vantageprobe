package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

var bridgeNow = time.Date(2026, 11, 28, 12, 0, 30, 0, time.UTC)

func newBridge(ids ...string) (*bridge, *endpointAgent) {
	e := &endpointAgent{}
	e.setObserve([]string{"pay.example.com", "*.corp.example.net"})
	b := &bridge{e: e, now: func() time.Time { return bridgeNow }, ids: map[string]bool{}}
	for _, id := range ids {
		b.ids[id] = true
	}
	return b, e
}

func call(b http.Handler, method, path, host, origin, ctype, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://"+host+path, strings.NewReader(body))
	r.Host = host
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if ctype != "" {
		r.Header.Set("Content-Type", ctype)
	}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	return w
}

const ext = "chrome-extension://abcdefghijklmnopabcdefghijklmnop"

func minuteJSON(domain string, extra string) string {
	ts := bridgeNow.Add(-time.Minute).UnixMilli()
	return `{"domain":"` + domain + `","ts":` + itoa(ts) + `,"requests":20,"errors":2,"pages":1,"ttfb_p50":180` + extra + `}`
}

func TestOnlyABrowserExtensionOnTheLoopbackNameIsServed(t *testing.T) {
	b, _ := newBridge()
	for _, c := range []struct {
		name, host, origin string
		want               int
	}{
		{"an extension on the loopback address", "127.0.0.1:17621", ext, 200},
		{"an extension on localhost", "localhost:17621", ext, 200},
		{"a Firefox extension", "127.0.0.1:17621", "moz-extension://1b2c-3d", 200},
		{"a web page", "127.0.0.1:17621", "https://evil.example", 403},
		{"a page on localhost", "127.0.0.1:17621", "http://localhost:3000", 403},
		{"no Origin at all (a script, not a browser page)", "127.0.0.1:17621", "", 403},
		{"a name that a page made resolve to 127.0.0.1 (rebinding)", "attacker.example:17621", ext, 403},
		{"an odd extension origin", "127.0.0.1:17621", "chrome-extension://a/b", 403},
	} {
		if got := call(b, "GET", "/v1/status", c.host, c.origin, "", "").Code; got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
}

func TestOnlyTheExtensionsNamedAreServedWhenSome(t *testing.T) {
	b, _ := newBridge("abcdefghijklmnopabcdefghijklmnop")
	if got := call(b, "GET", "/v1/status", "127.0.0.1:1", ext, "", "").Code; got != 200 {
		t.Fatal(got)
	}
	if got := call(b, "GET", "/v1/status", "127.0.0.1:1", "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", "", "").Code; got != 403 {
		t.Fatal(got)
	}
}

func TestAnAnswerIsAddressedToTheExtensionThatAsked(t *testing.T) {
	b, _ := newBridge()
	w := call(b, "OPTIONS", "/v1/observations", "127.0.0.1:1", ext, "", "")
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != ext || !strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "POST") {
		t.Fatalf("%d %v", w.Code, w.Header())
	}
	if call(b, "GET", "/v1/status", "127.0.0.1:1", ext, "", "").Header().Get("Cache-Control") != "no-store" {
		t.Fatal("not cached")
	}
	// a refused request carries no permission for the page to read it
	if v := call(b, "GET", "/v1/status", "127.0.0.1:1", "https://evil.example", "", "").Header().Get("Access-Control-Allow-Origin"); v != "" {
		t.Fatal(v)
	}
}

func TestStatusNamesTheChosenDomainsAndNothingElse(t *testing.T) {
	b, _ := newBridge()
	w := call(b, "GET", "/v1/status", "127.0.0.1:1", ext, "", "")
	body := w.Body.String()
	for _, want := range []string{`"agent":"vantageprobe-endpoint"`, `"pay.example.com"`, `"*.corp.example.net"`} {
		if !strings.Contains(body, want) {
			t.Errorf("%s lacks %s", body, want)
		}
	}
	if strings.Contains(strings.ToLower(body), "token") || strings.Contains(body, "http") {
		t.Fatalf("no credentials or addresses: %s", body)
	}
}

func TestOnlyMinutesOfChosenDomainsAreKept(t *testing.T) {
	b, e := newBridge()
	body := `{"minutes":[` + strings.Join([]string{
		minuteJSON("pay.example.com", ""),
		minuteJSON("social.example.org", ""),
		minuteJSON("crm.corp.example.net", ""),
		minuteJSON("corp.example.net.evil.io", ""),
		minuteJSON("https://PAY.example.com/x", ""), // reduced to the host
	}, ",") + `]}`
	w := call(b, "POST", "/v1/observations", "127.0.0.1:1", ext, "application/json", body)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"accepted":3`) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	var domains []string
	for _, m := range e.takeObserved() {
		domains = append(domains, m.Domain)
	}
	if strings.Join(domains, ",") != "pay.example.com,crm.corp.example.net,pay.example.com" {
		t.Fatalf("%v", domains)
	}
}

func TestMinutesAreCheckedForSense(t *testing.T) {
	_, e := newBridge()
	old := bridgeNow.Add(-5 * time.Hour).UnixMilli()
	future := bridgeNow.Add(time.Hour).UnixMilli()
	n := e.observed([]appMinute{
		{Domain: "pay.example.com", TS: old, Requests: 5},
		{Domain: "pay.example.com", TS: future, Requests: 5},
		{Domain: "pay.example.com", TS: bridgeNow.UnixMilli(), Requests: 0},
		{Domain: "pay.example.com", TS: bridgeNow.UnixMilli(), Requests: 5, Errors: 50, Pages: 99},
		{Domain: "*.example.com", TS: bridgeNow.UnixMilli(), Requests: 5},
	}, bridgeNow)
	if n != 1 {
		t.Fatalf("kept %d", n)
	}
	m := e.takeObserved()[0]
	if m.Errors != 5 || m.Pages != 5 {
		t.Fatalf("an error count cannot exceed the requests: %+v", m)
	}
}

func TestBadRequestsAreRefusedWithoutHarm(t *testing.T) {
	b, e := newBridge()
	for _, c := range []struct {
		name, ctype, body string
		want              int
	}{
		{"not JSON by type", "text/plain", `{"minutes":[]}`, 415},
		{"JSON that is not JSON", "application/json", `{"minutes":`, 400},
		{"the wrong shape", "application/json", `[1,2,3]`, 400},
	} {
		if got := call(b, "POST", "/v1/observations", "127.0.0.1:1", ext, c.ctype, c.body).Code; got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
	if call(b, "DELETE", "/v1/observations", "127.0.0.1:1", ext, "", "").Code != 404 || call(b, "GET", "/v1/nothing", "127.0.0.1:1", ext, "", "").Code != 404 {
		t.Fatal("only the two things it offers")
	}
	// a body far larger than any report is cut off, not stored
	huge := `{"minutes":[` + strings.Repeat(minuteJSON("pay.example.com", "")+",", 5000) + minuteJSON("pay.example.com", "") + `]}`
	call(b, "POST", "/v1/observations", "127.0.0.1:1", ext, "application/json", huge)
	if len(e.takeObserved()) > 600 {
		t.Fatal("one request cannot bring in more than a check-in carries")
	}
}

func TestARunawayExtensionIsSlowedDown(t *testing.T) {
	b, _ := newBridge()
	codes := map[int]int{}
	for i := 0; i < 200; i++ {
		codes[call(b, "GET", "/v1/status", "127.0.0.1:1", ext, "", "").Code]++
	}
	if codes[200] != 120 || codes[429] != 80 {
		t.Fatalf("%v", codes)
	}
	bridgeLater := bridgeNow.Add(61 * time.Second)
	b.now = func() time.Time { return bridgeLater }
	if call(b, "GET", "/v1/status", "127.0.0.1:1", ext, "", "").Code != 200 {
		t.Fatal("the budget renews each minute")
	}
}

func TestWhatWaitsIsSentOnceAndForgottenWhenADomainIsTakenOff(t *testing.T) {
	e := &endpointAgent{}
	e.setObserve([]string{"pay.example.com", "crm.example.com"})
	e.observed([]appMinute{
		{Domain: "pay.example.com", TS: bridgeNow.UnixMilli(), Requests: 3},
		{Domain: "crm.example.com", TS: bridgeNow.UnixMilli(), Requests: 4},
	}, bridgeNow)
	got := e.takeObserved()
	if len(got) != 2 {
		t.Fatal(len(got))
	}
	// more arrives while the check-in is in flight; only what was sent is dropped
	e.observed([]appMinute{{Domain: "pay.example.com", TS: bridgeNow.UnixMilli(), Requests: 9}}, bridgeNow)
	e.sentObserved(len(got))
	rest := e.takeObserved()
	if len(rest) != 1 || rest[0].Requests != 9 {
		t.Fatalf("%+v", rest)
	}
	// taken off the list: what waited for it goes, and nothing more is accepted
	e.setObserve([]string{"crm.example.com"})
	if len(e.takeObserved()) != 0 {
		t.Fatal("pay.example.com was removed")
	}
	e.setObserve(nil)
	if e.observed([]appMinute{{Domain: "crm.example.com", TS: bridgeNow.UnixMilli(), Requests: 1}}, bridgeNow) != 0 {
		t.Fatal("no list, nothing kept")
	}
}

func TestADomainIsWrittenTheWayTheControlPlaneWritesIt(t *testing.T) {
	for in, want := range map[string]string{
		"pay.example.com":                           "pay.example.com",
		"  PAY.Example.COM  ":                       "pay.example.com",
		"https://pay.example.com/login?next=/x#t":   "pay.example.com",
		"https://user:secret@pay.example.com:8443/": "pay.example.com",
		"pay.example.com.":                          "pay.example.com",
		"*.example.com":                             "*.example.com",
		"10.20.30.40":                               "10.20.30.40",
		"intranet":                                  "intranet",
		"":                                          "",
		"*":                                         "",
		"*.com":                                     "",
		"a b.com":                                   "",
		"under_score.com":                           "",
		"300.1.1.1":                                 "",
		"*.10.0.0.1":                                "",
		"42":                                        "",
	} {
		if got := normalizeAppDomain(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
	for _, c := range []struct {
		host, app string
		want      bool
	}{
		{"pay.example.com", "pay.example.com", true}, {"x.pay.example.com", "pay.example.com", false},
		{"pay.example.com", "*.example.com", true}, {"example.com", "*.example.com", true}, {"badexample.com", "*.example.com", false},
		{"example.com.evil.net", "*.example.com", false},
	} {
		if hostMatchesApp(c.host, c.app) != c.want {
			t.Errorf("%s vs %s", c.host, c.app)
		}
	}
}

func TestTheBridgeSwitchTakesEveryWayOfSayingNo(t *testing.T) {
	for _, off := range []string{"false", "off", "no", "0", "FALSE", "Off"} {
		t.Setenv("ENDPOINT_BRIDGE", off)
		if cfgEnvBool("ENDPOINT_BRIDGE", true) {
			t.Errorf("%q should turn the bridge off", off)
		}
	}
	for _, on := range []string{"", "true", "on", "yes", "1"} {
		t.Setenv("ENDPOINT_BRIDGE", on)
		if !cfgEnvBool("ENDPOINT_BRIDGE", true) {
			t.Errorf("%q should leave the bridge on", on)
		}
	}
}

func TestAnExtensionThatSendsNoOriginIsServedOnlyWithItsOwnHeader(t *testing.T) {
	b, _ := newBridge()
	req := func(origin, header string) int {
		r := httptest.NewRequest("GET", "/v1/status", nil)
		r.Host = "127.0.0.1:17621"
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if header != "" {
			r.Header.Set(extensionHeader, header)
		}
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		return w.Code
	}
	for _, c := range []struct {
		name, origin, header string
		want                 int
	}{
		{"no Origin and no header (a bare script)", "", "", 403},
		{"no Origin, with the header (an extension the browser sends no Origin for)", "", "1", 200},
		{"a web page cannot use the header to get in", "https://evil.example", "1", 403},
		{"an extension still gets in with its Origin", ext, "1", 200},
	} {
		if got := req(c.origin, c.header); got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
	// the preflight a page would need before it could send the header is refused, and an extension's names the header as allowed
	pre := call(b, "OPTIONS", "/v1/status", "127.0.0.1:1", "https://evil.example", "", "")
	if pre.Code != 403 {
		t.Fatalf("a page's preflight: %d", pre.Code)
	}
	if h := call(b, "OPTIONS", "/v1/status", "127.0.0.1:1", ext, "", "").Header().Get("Access-Control-Allow-Headers"); !strings.Contains(h, extensionHeader) {
		t.Fatalf("the preflight must allow the header: %q", h)
	}
	// with a list of allowed extensions, a request that names none cannot be one of them
	only, _ := newBridge("abcdefghijklmnopabcdefghijklmnop")
	r := httptest.NewRequest("GET", "/v1/status", nil)
	r.Host = "127.0.0.1:17621"
	r.Header.Set(extensionHeader, "1")
	w := httptest.NewRecorder()
	only.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("an id list refuses a request with no id: %d", w.Code)
	}
}
