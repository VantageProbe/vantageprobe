package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptrace"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ---- Multi-step API checks ----------------------------------------------------
// config.steps is a list of {name, method, url, headers, body, assertions, capture}.
// capture maps a variable name to "json $.path", "header Name" or "regex PATTERN" (first group).
// {{name}} in url, headers and body is replaced with a captured value. Without assertions a step
// passes on status < 400.

var varRe = regexp.MustCompile(`\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}`)

func substVars(s string, vars map[string]string) string {
	return varRe.ReplaceAllStringFunc(s, func(m string) string {
		return vars[varRe.FindStringSubmatch(m)[1]]
	})
}

func captureValue(spec string, v httpView) (string, error) {
	kind, rest, _ := strings.Cut(strings.TrimSpace(spec), " ")
	rest = strings.TrimSpace(rest)
	switch strings.ToLower(kind) {
	case "json":
		var doc any
		if err := json.Unmarshal(v.body, &doc); err != nil {
			return "", fmt.Errorf("response is not JSON")
		}
		val, ok := jsonPath(doc, rest)
		if !ok {
			return "", fmt.Errorf("%s not found", rest)
		}
		if s, ok := val.(string); ok {
			return s, nil
		}
		b, _ := json.Marshal(val)
		return string(b), nil
	case "header":
		h := v.header.Get(rest)
		if h == "" {
			return "", fmt.Errorf("header %s not set", rest)
		}
		return h, nil
	case "regex":
		re, err := regexp.Compile(rest)
		if err != nil {
			return "", err
		}
		m := re.FindStringSubmatch(string(v.body))
		if m == nil {
			return "", fmt.Errorf("pattern did not match")
		}
		if len(m) > 1 {
			return m[1], nil
		}
		return m[0], nil
	}
	return "", fmt.Errorf("unknown capture %q (use json, header or regex)", kind)
}

type apiStepResult struct {
	Name       string            `json:"name"`
	Method     string            `json:"method,omitempty"`
	URL        string            `json:"url,omitempty"`
	Status     int               `json:"status_code,omitempty"`
	Ms         int64             `json:"ms"`
	OK         bool              `json:"ok"`
	Skipped    bool              `json:"skipped,omitempty"` // not run: an earlier step failed
	Error      string            `json:"error,omitempty"`
	Assertions []assertionResult `json:"assertions,omitempty"`
	Request    *apiMessage       `json:"request,omitempty"`
	Response   *apiMessage       `json:"response,omitempty"`
	Phases     *apiPhases        `json:"phases,omitempty"`
	Captured   []string          `json:"captured,omitempty"` // the names of the values taken from the response; never the values
	// where the request stopped, when it did not get an answer, and who answered when it did
	FailedPhase string         `json:"failed_phase,omitempty"`
	Remote      string         `json:"remote_addr,omitempty"`
	ProxyAddr   string         `json:"proxy_addr,omitempty"`
	Proto       string         `json:"proto,omitempty"`
	TLS         map[string]any `json:"tls,omitempty"`
}

func runAPI(ctx context.Context, c Check) runOutput {
	steps, _ := c.Config["steps"].([]any)
	if len(steps) == 0 {
		return failed(fmt.Errorf("API check has no steps"))
	}
	vars := map[string]string{}
	traceID := ""
	if cfgBool(c.Config, "traceparent", false) {
		traceID = newTraceID()
	}
	tr, terr := transportFor(c)
	if terr != nil {
		return failed(terr)
	}
	client := &http.Client{Transport: tr}
	keep := cfgBool(c.Config, "api_bodies", true) // the request and response of every step, kept for the run page (turn off to keep only the outcome)
	var results []apiStepResult
	var secretVals []string
	timings := map[string]int64{}
	var totalDur time.Duration
	out := runOutput{Result: Result{Status: "passed"}}
	board := liveBoardFrom(ctx) // the person watching an on-demand run sees each step as it runs
	for i, raw := range steps {
		st, _ := raw.(map[string]any)
		name := cfgString(st, "name", fmt.Sprintf("step %d", i+1))
		res := apiStepResult{Name: name}
		live := board.start(name, len(steps))
		fail := func(msg string) {
			board.finish(live, res.Ms, liveErrorText(msg, secretVals))
			res.Error = msg
			results = append(results, res)
			out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("step %q: %s", name, msg)
		}
		method := strings.ToUpper(cfgString(st, "method", "GET"))
		var body io.Reader
		sentBody := ""
		if b := cfgString(st, "body", ""); b != "" {
			sentBody = substVars(b, vars)
			body = strings.NewReader(sentBody)
		}
		stepURL := substVars(cfgString(st, "url", ""), vars)
		res.Method, res.URL = method, redactStepURL(stepURL)
		req, err := http.NewRequestWithContext(ctx, method, stepURL, body)
		if err != nil {
			fail(err.Error())
			break
		}
		req.Header.Set("User-Agent", "vantageprobe-agent/"+version)
		if traceID != "" {
			req.Header.Set("traceparent", traceparent(traceID))
		}
		if h, ok := st["headers"].(map[string]any); ok {
			for k, v := range h {
				req.Header.Set(k, substVars(fmt.Sprint(v), vars))
			}
		}
		if cfgString(c.Config, "http_auth", "") != "" && req.Header.Get("Authorization") == "" { // the check's sign-in, unless the step brings its own
			if err := applySignIn(ctx, req, c, tr); err != nil {
				res.FailedPhase = "sign-in"
				fail("Sign-in: " + err.Error())
				break
			}
		}
		if keep {
			rq := &apiMessage{Headers: redactHeaders(req.Header), ContentType: req.Header.Get("Content-Type")}
			if sentBody != "" {
				rq.BodyBytes = len(sentBody)
				rq.Body, rq.Truncated, rq.Note = keepBody(rq.ContentType, []byte(sentBody), maxRequestBodyKept)
			}
			res.Request = rq
		}
		t0 := time.Now()
		pt := &phaseTimer{start: t0}
		rc := newReach()
		trace := pt.trace()
		rc.watch(trace)
		rc.hop(hopProxy(tr, req), req.URL.Scheme == "https")
		req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
		resp, err := client.Do(req)
		if err != nil {
			spent := time.Since(t0)
			res.Ms = ms(spent)
			totalDur += spent // a request that never got an answer still took its time
			timings[name] = res.Ms
			stage, remote := rc.where()
			res.FailedPhase, res.Remote, res.ProxyAddr = stage, remote, rc.proxyUsed()
			if keep {
				ph := pt.phases(time.Now(), rc)
				ph.spend(stage, spent)
				res.Phases = &ph
			}
			fail(failureText(err, stage, remote, req.URL.Hostname(), rc.proxyUsed(), spent))
			break
		}
		data, rerr := io.ReadAll(io.LimitReader(resp.Body, 5<<20))
		resp.Body.Close()
		done := time.Now()
		totalDur += done.Sub(t0)
		res.Ms, res.Status = ms(done.Sub(t0)), resp.StatusCode
		_, res.Remote = rc.where()
		res.ProxyAddr = rc.proxyUsed()
		res.Proto, res.TLS = resp.Proto, tlsFacts(resp.TLS)
		if rerr != nil && !errors.Is(rerr, io.EOF) {
			res.FailedPhase = stageDownload
			timings[name] = res.Ms
			fail(failureText(rerr, stageDownload, res.Remote, req.URL.Hostname(), rc.proxyUsed(), done.Sub(t0)))
			break
		}
		if keep {
			rs := &apiMessage{Headers: redactHeaders(resp.Header), ContentType: resp.Header.Get("Content-Type"), BodyBytes: len(data)}
			rs.Body, rs.Truncated, rs.Note = keepBody(rs.ContentType, bytes.TrimSpace(data), maxResponseBodyKept)
			res.Response = rs
			ph := pt.phases(done, rc)
			res.Phases = &ph
		}
		timings[name] = res.Ms
		view := httpView{status: resp.StatusCode, body: bytes.TrimSpace(data), header: resp.Header, totalMs: res.Ms}
		if list, ok := st["assertions"].([]any); ok && len(list) > 0 {
			r, f := evalAssertions(list, view)
			for i := range r {
				if assertionAboutCredential(r[i].Text) {
					r[i].Got = redacted // "json $.access_token exists" read the token itself
				} else {
					r[i].Got = scrubText(r[i].Got)
				}
			}
			res.Assertions = r
			if f != "" {
				fail(f)
				break
			}
		} else if resp.StatusCode >= 400 {
			fail(fmt.Sprintf("unexpected HTTP status %d", resp.StatusCode))
			break
		}
		if caps, ok := st["capture"].(map[string]any); ok {
			bad := ""
			for k, spec := range caps {
				val, err := captureValue(fmt.Sprint(spec), view)
				if err != nil {
					bad = fmt.Sprintf("could not capture %q: %v", k, err)
					break
				}
				vars[k] = val
				res.Captured = append(res.Captured, k)
				if isCredentialName(k) || isCredentialName(fmt.Sprint(spec)) {
					secretVals = append(secretVals, val) // wherever a later step sends it, it is not kept
				}
			}
			if bad != "" {
				fail(bad)
				break
			}
		}
		res.OK = true
		board.finish(live, res.Ms, "")
		results = append(results, res)
	}
	passed := 0
	for _, r := range results {
		if r.OK {
			passed++
		}
	}
	for i := len(results); i < len(steps); i++ { // the steps that never ran, so the run says what was not tried
		st, _ := steps[i].(map[string]any)
		results = append(results, apiStepResult{Name: cfgString(st, "name", fmt.Sprintf("step %d", i+1)), Method: strings.ToUpper(cfgString(st, "method", "GET")), URL: redactStepURL(cfgString(st, "url", "")), Skipped: true})
	}
	scrubSecrets(results, secretVals)
	if len(secretVals) > 0 {
		out.Result.Error = scrubText(out.Result.Error)
		for _, v := range secretVals {
			if len(v) >= 4 {
				out.Result.Error = strings.ReplaceAll(out.Result.Error, v, redacted)
			}
		}
	}
	out.Result.Steps = timings
	out.Result.DurationMs = ms(totalDur) // one clock for the run and for the transaction time, not a sum of figures each rounded
	completion := 0.0
	if len(steps) > 0 {
		completion = float64(passed) / float64(len(steps)) * 100
	}
	apiData := map[string]any{
		"api_steps":      results,
		"steps_total":    len(steps),
		"steps_passed":   passed,
		"completion_pct": completion,      // how much of the flow worked: 4 of 5 steps is 80
		"transaction_ms": tenth(totalDur), // the time of all the requests together, with a decimal (a fast API answers in under a millisecond)
	}
	if traceID != "" {
		apiData["trace_id"] = traceID
	}
	out.Result.Data = mustJSON(apiData)
	return out
}

// ---- ICMP ping ------------------------------------------------------------------

var (
	pingLossRe = regexp.MustCompile(`(\d+) packets transmitted, (\d+) (?:packets )?received.*?([\d.]+)% packet loss`)
	pingRttRe  = regexp.MustCompile(`= ([\d.]+)/([\d.]+)/([\d.]+)(?:/([\d.]+))? ms`)
	pingTimeRe = regexp.MustCompile(`time[=<]([\d.]+) ?ms`)
)

type pingStats struct {
	Sent, Received          int
	LossPct                 float64
	MinMs, AvgMs, MaxMs, SD float64
	// JitterMs is the mean absolute difference between consecutive replies, the figure mtr calls Javg and the other checks report as jitter. Known only
	// when at least two replies were read (HasJitter), so a ping that prints no per-reply times is "unknown", not "no jitter".
	JitterMs  float64
	HasJitter bool
}

func parsePing(out string) (pingStats, error) {
	var s pingStats
	m := pingLossRe.FindStringSubmatch(out)
	if m == nil {
		return s, fmt.Errorf("could not read ping output")
	}
	s.Sent, _ = strconv.Atoi(m[1])
	s.Received, _ = strconv.Atoi(m[2])
	s.LossPct, _ = strconv.ParseFloat(m[3], 64)
	if r := pingRttRe.FindStringSubmatch(out); r != nil {
		s.MinMs, _ = strconv.ParseFloat(r[1], 64)
		s.AvgMs, _ = strconv.ParseFloat(r[2], 64)
		s.MaxMs, _ = strconv.ParseFloat(r[3], 64)
		if r[4] != "" {
			s.SD, _ = strconv.ParseFloat(r[4], 64)
		}
	}
	var prev float64
	var diffs float64
	var n int
	for _, m := range pingTimeRe.FindAllStringSubmatch(out, -1) {
		v, err := strconv.ParseFloat(m[1], 64)
		if err != nil {
			continue
		}
		if n > 0 {
			diffs += math.Abs(v - prev)
		}
		prev = v
		n++
	}
	if n >= 2 {
		s.JitterMs, s.HasJitter = diffs/float64(n-1), true
	}
	return s, nil
}

// pingData is what a ping run reports. jitter_ms is the mean difference between consecutive replies, as for the other checks; the standard deviation
// of the replies is stdev_ms. A figure the ping tool did not give is left out.
func pingData(st pingStats) json.RawMessage {
	d := map[string]any{"sent": st.Sent, "received": st.Received, "loss_pct": st.LossPct, "min_ms": st.MinMs, "avg_ms": st.AvgMs, "max_ms": st.MaxMs, "dest_loss_pct": st.LossPct}
	if st.HasJitter {
		d["jitter_ms"] = math.Round(st.JitterMs*100) / 100
	}
	if st.SD > 0 {
		d["stdev_ms"] = st.SD
	}
	return mustJSON(d)
}

func runPing(ctx context.Context, c Check) runOutput {
	if err := safeArg("target", c.Target); err != nil {
		return failed(err)
	}
	count := clampInt(cfgInt(c.Config, "count", 5), 1, 50)
	if st, ok, err := pingEngine(ctx, c.Target, count); ok {
		if err != nil {
			return failed(fmt.Errorf("ping failed: %w", err))
		}
		return pingResult(c, st)
	}
	bin := "ping"
	args := []string{"-c", strconv.Itoa(count), "-i", "0.3", "-W", "2", c.Target}
	b, err := exec.CommandContext(ctx, bin, args...).CombinedOutput()
	st, perr := parsePing(string(b))
	if perr != nil {
		if _, lookErr := exec.LookPath(bin); lookErr != nil {
			return failed(fmt.Errorf("ping is not installed on this agent"))
		}
		if err != nil {
			if msg := lastLine(string(b)); msg != "" {
				return failed(fmt.Errorf("ping failed: %s", strings.TrimPrefix(msg, "ping: ")))
			}
			return failed(fmt.Errorf("ping failed: %w", err))
		}
		return failed(perr)
	}
	return pingResult(c, st)
}

// pingResult turns the figures of a ping run into the check's result, whichever way they were measured.
func pingResult(c Check, st pingStats) runOutput {
	// Round to whole ms, but never to 0 when replies came back: the job runner treats 0 as "not
	// set" and would
	// store the wall time of the whole ping run (over a second) as the latency of a sub-millisecond
	// LAN target.
	avgMs := int64(st.AvgMs + 0.5)
	if avgMs == 0 && st.Received > 0 {
		avgMs = 1
	}
	out := runOutput{Result: Result{Status: "passed", DurationMs: avgMs, Steps: map[string]int64{"avg": avgMs, "max": int64(st.MaxMs + 0.5)},
		Data: pingData(st)}}
	maxLoss := float64(cfgInt(c.Config, "loss_threshold", 20))
	maxAvg := cfgInt(c.Config, "max_avg_ms", 0)
	switch {
	case st.Received == 0:
		out.Result.Status, out.Result.Error = "failed", "no replies (100% loss)"
	case st.LossPct > maxLoss:
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("%.0f%% packet loss (limit %.0f%%)", st.LossPct, maxLoss)
	case maxAvg > 0 && st.AvgMs > float64(maxAvg):
		out.Result.Status, out.Result.Error = "failed", fmt.Sprintf("average %.0f ms is over the %d ms limit", st.AvgMs, maxAvg)
	}
	return out
}
