package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---- HTTP assertions ---------------------------------------------------------
// Each assertion is {kind, name?, op, value}. kinds: status, body, header, json, time.

type httpView struct {
	status  int
	body    []byte
	header  http.Header
	totalMs int64
}

func compare(op, got, want string) (bool, error) {
	switch op {
	case "=", "==", "equals":
		return got == want, nil
	case "!=", "not_equals":
		return got != want, nil
	case "contains":
		return strings.Contains(got, want), nil
	case "not_contains":
		return !strings.Contains(got, want), nil
	case "matches":
		re, err := regexp.Compile(want)
		if err != nil {
			return false, fmt.Errorf("bad pattern %q", want)
		}
		return re.MatchString(got), nil
	case "<", ">", "<=", ">=":
		a, e1 := strconv.ParseFloat(got, 64)
		b, e2 := strconv.ParseFloat(want, 64)
		if e1 != nil || e2 != nil {
			return false, fmt.Errorf("%q and %q are not numbers", got, want)
		}
		switch op {
		case "<":
			return a < b, nil
		case ">":
			return a > b, nil
		case "<=":
			return a <= b, nil
		}
		return a >= b, nil
	}
	return false, fmt.Errorf("unknown operator %q", op)
}

// jsonPath walks $.a.b[0].c over decoded JSON.
func jsonPath(doc any, path string) (any, bool) {
	path = strings.TrimPrefix(strings.TrimPrefix(path, "$"), ".")
	cur := doc
	for _, part := range strings.FieldsFunc(path, func(r rune) bool { return r == '.' }) {
		name, idxs := part, []int(nil)
		if i := strings.Index(part, "["); i >= 0 {
			name = part[:i]
			for _, m := range regexp.MustCompile(`\[(\d+)\]`).FindAllStringSubmatch(part[i:], -1) {
				n, _ := strconv.Atoi(m[1])
				idxs = append(idxs, n)
			}
		}
		if name != "" {
			m, ok := cur.(map[string]any)
			if !ok {
				return nil, false
			}
			if cur, ok = m[name]; !ok {
				return nil, false
			}
		}
		for _, n := range idxs {
			a, ok := cur.([]any)
			if !ok || n >= len(a) {
				return nil, false
			}
			cur = a[n]
		}
	}
	return cur, true
}

type assertionResult struct {
	Text string `json:"text"`
	OK   bool   `json:"ok"`
	Got  string `json:"got,omitempty"`
}

func evalAssertions(raw any, v httpView) (results []assertionResult, firstFail string) {
	list, _ := raw.([]any)
	var doc any
	var docErr error
	docParsed := false
	for _, item := range list {
		a, _ := item.(map[string]any)
		kind, name, op := cfgString(a, "kind", ""), cfgString(a, "name", ""), cfgString(a, "op", "=")
		want := fmt.Sprint(a["value"])
		text := strings.TrimSpace(kind + " " + name + " " + op + " " + want)
		var got string
		exists := true
		switch kind {
		case "status":
			got = strconv.Itoa(v.status)
		case "time":
			got = strconv.FormatInt(v.totalMs, 10)
		case "body":
			got = string(v.body)
		case "header":
			_, exists = v.header[http.CanonicalHeaderKey(name)]
			got = v.header.Get(name)
		case "json":
			if !docParsed {
				docErr = json.Unmarshal(v.body, &doc)
				docParsed = true
			}
			if docErr != nil {
				results = append(results, assertionResult{Text: text, Got: "response is not JSON"})
				if firstFail == "" {
					firstFail = "assertion failed: " + text + " (response is not JSON)"
				}
				continue
			}
			var val any
			val, exists = jsonPath(doc, name)
			if exists {
				if s, ok := val.(string); ok {
					got = s
				} else {
					b, _ := json.Marshal(val)
					got = string(b)
				}
			}
		default:
			results = append(results, assertionResult{Text: text, Got: "unknown kind"})
			if firstFail == "" {
				firstFail = "assertion failed: unknown kind " + kind
			}
			continue
		}
		var ok bool
		var err error
		if op == "exists" {
			ok = exists
		} else if op == "not_exists" {
			ok = !exists
		} else if !exists {
			ok, err = false, nil
		} else {
			ok, err = compare(op, got, want)
		}
		shown := got
		if len(shown) > 60 {
			shown = shown[:60] + "…"
		}
		if err != nil {
			shown = err.Error()
		}
		if !exists && op != "not_exists" {
			shown = "missing"
		}
		results = append(results, assertionResult{Text: text, OK: ok, Got: shown})
		if !ok && firstFail == "" {
			firstFail = fmt.Sprintf("assertion failed: %s (got %s)", text, shown)
		}
	}
	return
}

// ---- DNS across several resolvers --------------------------------------------

func runDNSMulti(ctx context.Context, c Check, servers []string) runOutput {
	type one struct {
		Server  string   `json:"server"`
		Answers []string `json:"answers,omitempty"`
		Ms      int64    `json:"ms"`
		Error   string   `json:"error,omitempty"`
	}
	var all []one
	steps := map[string]int64{}
	var slowest int64
	for _, s := range servers {
		cc := c
		cc.Config = map[string]any{}
		for k, v := range c.Config {
			cc.Config[k] = v
		}
		cc.Config["server"] = s
		cc.Config["servers"] = ""
		out := runDNS(ctx, cc)
		o := one{Server: s, Ms: out.Result.DurationMs, Error: out.Result.Error}
		var d struct {
			Answers []string `json:"answers"`
		}
		_ = json.Unmarshal(out.Result.Data, &d)
		sort.Strings(d.Answers)
		o.Answers = d.Answers
		all = append(all, o)
		steps[s] = o.Ms
		if o.Ms > slowest {
			slowest = o.Ms
		}
	}
	res := Result{Status: "passed", Steps: steps, DurationMs: slowest, Data: mustJSON(map[string]any{"resolvers": all})}
	for _, o := range all {
		if o.Error != "" {
			res.Status, res.Error = "failed", fmt.Sprintf("%s failed: %s", o.Server, o.Error)
			return runOutput{Result: res}
		}
	}
	answered := make([]resolverAnswer, 0, len(all))
	for _, o := range all {
		answered = append(answered, resolverAnswer{Server: o.Server, Answers: o.Answers})
	}
	if msg := dnsDisagreement(answered, cfgString(c.Config, "agreement", "exact")); msg != "" {
		res.Status, res.Error = "failed", msg
	}
	return runOutput{Result: res}
}

// resolverAnswer is what one resolver said for the name.
type resolverAnswer struct {
	Server  string
	Answers []string
}

// dnsDisagreement says how the resolvers' answers differ, or nothing when they agree as far as the check asks. A name behind a CDN or a round-robin set gives
// different addresses to different resolvers and at different times, so "exact" (every resolver gives the same set) is not what such a name should be held to:
// "overlap" asks only that every resolver shares at least one address with the first, which catches a resolver that is serving something else altogether,
// and "any" asks only that each answered.
func dnsDisagreement(all []resolverAnswer, mode string) string {
	if len(all) < 2 || mode == "any" {
		return ""
	}
	first := all[0]
	for _, o := range all[1:] {
		switch mode {
		case "overlap":
			shared := false
			for _, a := range o.Answers {
				for _, b := range first.Answers {
					if a == b {
						shared = true
					}
				}
			}
			if !shared {
				return fmt.Sprintf("resolvers share no answer: %s says %v, %s says %v", first.Server, first.Answers, o.Server, o.Answers)
			}
		default:
			if strings.Join(o.Answers, ",") != strings.Join(first.Answers, ",") {
				return fmt.Sprintf("resolvers disagree: %s says %v, %s says %v", first.Server, first.Answers, o.Server, o.Answers)
			}
		}
	}
	return ""
}

// ---- TLS certificate ---------------------------------------------------------

func runSSL(ctx context.Context, c Check) runOutput {
	host, port := c.Target, "443"
	if h, p, err := net.SplitHostPort(c.Target); err == nil {
		host, port = h, p
	}
	warn := cfgInt(c.Config, "warn_days", 14)
	start := time.Now()
	d := &net.Dialer{}
	raw, di, err := dialTimed(ctx, d, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return dialFailure(err, net.JoinHostPort(host, port), time.Since(start))
	}
	connected := time.Since(start)
	steps := map[string]int64{}
	di.record(steps, start)
	conn := tls.Client(raw, &tls.Config{ServerName: host, InsecureSkipVerify: true}) // verified by hand below to still report an expired certificate
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	if err := conn.HandshakeContext(ctx); err != nil {
		return runOutput{Result: Result{
			Status: "failed", DurationMs: ms(time.Since(start)), Steps: steps,
			Error: failureText(err, stageTLS, raw.RemoteAddr().String(), host, "", time.Since(start)),
			Data:  mustJSON(map[string]any{"failed_phase": stageTLS, "remote_addr": raw.RemoteAddr().String()}),
		}}
	}
	took := time.Since(start)
	certs := conn.ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return failed(fmt.Errorf("server sent no certificate"))
	}
	leaf := certs[0]
	left := time.Until(leaf.NotAfter)
	daysLeft := int(math.Floor(left.Hours() / 24)) // rounded down, so 12 hours past the end is -1, not 0
	inter := x509.NewCertPool()
	for _, ic := range certs[1:] {
		inter.AddCert(ic)
	}
	_, verr := leaf.Verify(x509.VerifyOptions{DNSName: host, Intermediates: inter, Roots: trustPool()})
	data := map[string]any{
		"subject": leaf.Subject.CommonName, "issuer": leaf.Issuer.CommonName, "san": leaf.DNSNames,
		"not_after": leaf.NotAfter.UTC().Format(time.RFC3339), "days_left": daysLeft,
		"tls_version": tls.VersionName(conn.ConnectionState().Version), "chain_length": len(certs),
	}
	out := runOutput{Result: Result{Status: "passed", DurationMs: ms(took),
		Steps: steps, Data: mustJSON(data)}}
	steps["tls"] = ms(took - connected)
	switch {
	case left < 0:
		out.Result.Status, out.Result.Error = "failed", "certificate expired "+sinceText(-left)+" ago"
	case verr != nil && cfgString(c.Config, "verify", "true") != "false":
		out.Result.Status, out.Result.Error = "failed", "certificate is not trusted: "+verr.Error()
	case daysLeft < warn:
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("certificate expires in %d days (alert below %d)", daysLeft, warn)
	}
	return out
}

// ---- BGP: origin and visibility of a prefix from RIPEstat (public RIPE RIS data) ----

func ripeBase() string { return getenv("RIPESTAT_URL", "https://stat.ripe.net") }

func ripeGet(ctx context.Context, path string, q url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, "GET", ripeBase()+path+"?"+q.Encode(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "vantageprobe-agent/"+version)
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("RIPEstat answered %d", resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(out)
}

type bgpUpdates struct{ announced, withdrawn int }

// bgpUpdateCounts totals the announcements and withdrawals RIS collectors saw for the prefix in the
// last window minutes.
func bgpUpdateCounts(ctx context.Context, prefix string, window int) (*bgpUpdates, error) {
	now := time.Now().UTC()
	var out struct {
		Data struct {
			Updates []struct {
				Announcements int `json:"announcements"`
				Withdrawals   int `json:"withdrawals"`
			} `json:"updates"`
		} `json:"data"`
	}
	q := url.Values{"resource": {prefix}, "starttime": {now.Add(-time.Duration(window) * time.Minute).Format("2006-01-02T15:04:05")}, "endtime": {now.Format("2006-01-02T15:04:05")}}
	if err := ripeGet(ctx, "/data/bgp-update-activity/data.json", q, &out); err != nil {
		return nil, err
	}
	u := &bgpUpdates{}
	for _, x := range out.Data.Updates {
		u.announced += x.Announcements
		u.withdrawn += x.Withdrawals
	}
	return u, nil
}

type bgpPaths struct {
	peers, changed int
	compared       bool // there was an earlier run to compare with
}

// The AS path each RIS peer used at the previous run, per check. It lives in memory, so the first
// run after an agent restart has nothing to compare with and reports no change.
var (
	bgpSeenMu sync.Mutex
	bgpSeen   = map[string]map[string]string{}
)

// bgpPathChanges counts the RIS peers whose path to the prefix differs from the previous run.
func bgpPathChanges(ctx context.Context, c Check) (*bgpPaths, error) {
	var out struct {
		Data struct {
			State []struct {
				Source string `json:"source_id"`
				Path   []int  `json:"path"`
			} `json:"bgp_state"`
		} `json:"data"`
	}
	if err := ripeGet(ctx, "/data/bgp-state/data.json", url.Values{"resource": {c.Target}}, &out); err != nil {
		return nil, err
	}
	cur := map[string]string{}
	for _, r := range out.Data.State {
		parts := make([]string, len(r.Path))
		for i, a := range r.Path {
			parts[i] = strconv.Itoa(a)
		}
		cur[r.Source] = strings.Join(parts, " ")
	}
	key := c.ID
	if key == "" {
		key = c.Target
	}
	bgpSeenMu.Lock()
	defer bgpSeenMu.Unlock()
	prev, had := bgpSeen[key]
	if len(bgpSeen) > 5000 {
		bgpSeen = map[string]map[string]string{}
	}
	bgpSeen[key] = cur
	res := &bgpPaths{peers: len(cur), compared: had}
	if had {
		for src, p := range cur {
			if old, ok := prev[src]; ok && old != p {
				res.changed++
			}
		}
	}
	return res, nil
}

func runBGP(ctx context.Context, c Check) runOutput {
	start := time.Now()
	var ov struct {
		Data struct {
			Announced bool   `json:"announced"`
			Resource  string `json:"resource"`
			ASNs      []struct {
				ASN    int    `json:"asn"`
				Holder string `json:"holder"`
			} `json:"asns"`
		} `json:"data"`
	}
	if err := ripeGet(ctx, "/data/prefix-overview/data.json", url.Values{"resource": {c.Target}}, &ov); err != nil {
		return failed(err)
	}
	var rs struct {
		Data struct {
			Visibility map[string]struct {
				Seeing int `json:"ris_peers_seeing"`
				Total  int `json:"total_ris_peers"`
			} `json:"visibility"`
		} `json:"data"`
	}
	_ = ripeGet(ctx, "/data/routing-status/data.json", url.Values{"resource": {c.Target}}, &rs) // visibility is best effort
	fam := "v4"
	if strings.Contains(c.Target, ":") {
		fam = "v6"
	}
	vis := -1.0
	if v, ok := rs.Data.Visibility[fam]; ok && v.Total > 0 {
		vis = 100 * float64(v.Seeing) / float64(v.Total)
	}
	var upd *bgpUpdates
	var updErr, pathErr error
	maxUpdates, maxPaths := cfgInt(c.Config, "max_updates", 0), cfgInt(c.Config, "max_path_changes", -1) // 0 is allowed: any change fails
	window := clampInt(cfgInt(c.Config, "window_minutes", 60), 5, 1440)
	if ov.Data.Announced {
		upd, updErr = bgpUpdateCounts(ctx, c.Target, window)
	}
	var paths *bgpPaths
	if ov.Data.Announced {
		paths, pathErr = bgpPathChanges(ctx, c)
	}
	var origins []string
	var originList []map[string]any
	for _, a := range ov.Data.ASNs {
		origins = append(origins, "AS"+strconv.Itoa(a.ASN))
		originList = append(originList, map[string]any{"asn": a.ASN, "holder": a.Holder})
	}
	data := map[string]any{"prefix": ov.Data.Resource, "announced": ov.Data.Announced, "origins": originList}
	if vis >= 0 {
		data["visibility_pct"] = vis
	}
	if upd != nil {
		data["updates_announced"], data["updates_withdrawn"], data["updates_window_minutes"] = upd.announced, upd.withdrawn, window
	}
	if paths != nil {
		data["peers_seen"] = paths.peers
		if paths.compared {
			data["path_changes"] = paths.changed
		}
	}
	res := Result{Status: "passed", DurationMs: ms(time.Since(start)), Steps: map[string]int64{"ripestat": ms(time.Since(start))}, Data: mustJSON(data)}
	expected := strings.FieldsFunc(strings.ToUpper(cfgString(c.Config, "expected_asn", "")), func(r rune) bool { return r == ',' || r == ' ' })
	for i, e := range expected {
		if !strings.HasPrefix(e, "AS") {
			expected[i] = "AS" + e
		}
	}
	switch {
	case !ov.Data.Announced:
		res.Status, res.Error = "failed", fmt.Sprintf("%s is not announced in BGP (no route seen)", c.Target)
	case len(expected) > 0 && !anyIn(origins, expected):
		res.Status, res.Error = "failed", fmt.Sprintf("origin changed: announced by %s, expected %s", strings.Join(origins, ", "), strings.Join(expected, ", "))
	case len(expected) > 0 && !allIn(origins, expected):
		res.Status, res.Error = "failed", fmt.Sprintf("extra origin: announced by %s, expected only %s (possible hijack)", strings.Join(origins, ", "), strings.Join(expected, ", "))
	case vis >= 0 && vis < float64(cfgInt(c.Config, "min_visibility", 0)):
		res.Status, res.Error = "failed", fmt.Sprintf("only %.0f%% of RIS peers see the prefix (minimum %d%%)", vis, cfgInt(c.Config, "min_visibility", 0))
	case maxUpdates > 0 && updErr != nil:
		res.Status, res.Error = "failed", "could not read BGP update activity: "+updErr.Error()
	case maxUpdates > 0 && upd != nil && upd.announced+upd.withdrawn > maxUpdates:
		res.Status, res.Error = "failed", fmt.Sprintf("%d BGP updates for the prefix in the last %d minutes (%d announcements, %d withdrawals; limit %d)", upd.announced+upd.withdrawn, window, upd.announced, upd.withdrawn, maxUpdates)
	case maxPaths >= 0 && pathErr != nil:
		res.Status, res.Error = "failed", "could not read BGP paths: "+pathErr.Error()
	case maxPaths >= 0 && paths != nil && paths.compared && paths.changed > maxPaths:
		res.Status, res.Error = "failed", fmt.Sprintf("%d of %d RIS peers changed their path to the prefix since the previous run (limit %d)", paths.changed, paths.peers, maxPaths)
	}
	return runOutput{Result: res}
}

func anyIn(have, want []string) bool {
	for _, h := range have {
		for _, w := range want {
			if h == w {
				return true
			}
		}
	}
	return false
}

func allIn(have, want []string) bool {
	for _, h := range have {
		found := false
		for _, w := range want {
			if h == w {
				found = true
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// sinceText says how long ago something ended: in hours below two days, in days beyond.
func sinceText(d time.Duration) string {
	if d < 48*time.Hour {
		h := int(d.Hours())
		if h < 1 {
			return "less than an hour"
		}
		return fmt.Sprintf("%d hours", h)
	}
	return fmt.Sprintf("%d days", int(d.Hours()/24))
}
